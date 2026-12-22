const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const fs = require("fs");
const QRCode = require("qrcode");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const DATA_FILE = path.join(__dirname, "quizzes.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/host", (req, res) => res.sendFile(path.join(__dirname, "public", "host.html")));
app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));

const DEFAULT_QUIZZES = [
  {
    id: "demo-1",
    title: "ชุดคำถามทดสอบระบบ (Default)",
    questions: [
      {
        q: "ภาษาใดที่ใช้จัดการโครงสร้างหลักของหน้าเว็บ (HTML)?",
        options: ["HyperText Markup Language", "High Transfer Machine Logic", "Home Tool Markup Link", "Hyperlink Text Mode"],
        answer: 0,
        timeLimit: 15,
        points: 1000
      },
      {
        q: "ดาวเคราะห์ดวงใดในระบบสุริยะที่อยู่ใกล้ดวงอาทิตย์ที่สุด?",
        options: ["ดาวศุกร์", "โลก", "ดาวอังคาร", "ดาวพุธ"],
        answer: 3,
        timeLimit: 15,
        points: 1000
      }
    ]
  }
];

function loadQuizzes() {
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULT_QUIZZES, null, 2), "utf8");
    return DEFAULT_QUIZZES;
  }
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function saveQuizzes(quizzes) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(quizzes, null, 2), "utf8");
}

app.get("/api/quizzes", (req, res) => {
  res.json(loadQuizzes());
});

app.post("/api/quizzes", (req, res) => {
  const { title, questions } = req.body;
  if (!title || !Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: "กรุณาระบุชื่อชุดคำถามและเพิ่มอย่างน้อย 1 ข้อ" });
  }
  const quizzes = loadQuizzes();
  const normalizedQuestions = questions.map(item => ({
    q: String(item.q || "").trim(),
    options: Array.isArray(item.options) ? item.options.slice(0, 4).map(o => String(o || "").trim()) : [],
    answer: Math.max(0, Math.min(3, Number(item.answer) || 0)),
    timeLimit: Math.max(5, Math.min(120, Number(item.timeLimit) || 15)),
    points: Math.max(100, Math.min(10000, Number(item.points) || 1000))
  }));

  const newQuiz = {
    id: "quiz-" + Date.now(),
    title: title.trim(),
    questions: normalizedQuestions
  };
  quizzes.push(newQuiz);
  saveQuizzes(quizzes);
  res.status(201).json(newQuiz);
});

app.delete("/api/quizzes/:id", (req, res) => {
  const quizzes = loadQuizzes().filter(q => q.id !== req.params.id);
  saveQuizzes(quizzes);
  res.json({ ok: true });
});

const rooms = {};

function generatePin() {
  let pin;
  do {
    pin = Math.floor(100000 + Math.random() * 900000).toString();
  } while (rooms[pin]);
  return pin;
}

function getSortedPlayers(room) {
  return Object.values(room.players)
    .map(p => ({ id: p.id, nickname: p.nickname, score: p.score }))
    .sort((a, b) => b.score - a.score);
}

function calculateScore(isCorrect, elapsedSec, limitSec, maxPoints = 1000) {
  if (!isCorrect) return 0;
  const base = maxPoints * 0.5;
  const ratio = Math.max(0, Math.min(1, 1 - elapsedSec / limitSec));
  return Math.round(base + base * ratio);
}

function finishQuestion(pin) {
  const room = rooms[pin];
  if (!room || room.state !== "question") return;

  clearTimeout(room.timer);
  room.state = "reveal";

  const qData = room.questions[room.currentIndex];
  const leaderboard = getSortedPlayers(room);

  io.to(room.hostId).emit("question_result", {
    correctAnswer: qData.answer,
    correctText: qData.options[qData.answer],
    leaderboard: leaderboard.slice(0, 5),
    isLastQuestion: room.currentIndex >= room.questions.length - 1
  });

  Object.values(room.players).forEach(p => {
    const rank = leaderboard.findIndex(item => item.id === p.id) + 1;
    io.to(p.id).emit("question_result", {
      answered: p.lastAnswered,
      isCorrect: p.lastCorrect,
      gained: p.lastGained,
      totalScore: p.score,
      rank
    });
  });
}

function advanceQuestion(pin) {
  const room = rooms[pin];
  if (!room) return;

  room.currentIndex++;
  if (room.currentIndex >= room.questions.length) {
    room.state = "podium";
    clearTimeout(room.timer);
    io.to(pin).emit("game_over", { leaderboard: getSortedPlayers(room) });
    return;
  }

  room.state = "question";
  room.questionStartTime = Date.now();
  const qData = room.questions[room.currentIndex];
  const timeLimit = Math.max(5, Number(qData.timeLimit) || 15);

  Object.values(room.players).forEach(p => {
    p.lastAnswered = false;
    p.lastCorrect = false;
    p.lastGained = 0;
  });

  io.to(pin).emit("new_question", {
    index: room.currentIndex,
    total: room.questions.length,
    q: qData.q,
    options: qData.options,
    timeLimit,
    points: Number(qData.points) || 1000,
    totalPlayers: Object.keys(room.players).length
  });

  clearTimeout(room.timer);
  room.timer = setTimeout(() => finishQuestion(pin), timeLimit * 1000);
}

io.on("connection", socket => {
  socket.on("create_room", async (payload = {}) => {
    try {
      const quizId = typeof payload === "string" ? payload : payload.quizId;
      const quizzes = loadQuizzes();
      const selectedQuiz = quizzes.find(q => String(q.id) === String(quizId)) || quizzes[0];

      if (!selectedQuiz || !selectedQuiz.questions.length) {
        return socket.emit("join_error", "ยังไม่มีชุดคำถาม กรุณาไปที่หน้า /admin เพื่อสร้างก่อน");
      }

      const pin = generatePin();
      const protocol = socket.handshake.headers["x-forwarded-proto"] || "https";
      const host = socket.handshake.headers["x-forwarded-host"] || socket.handshake.headers.host;
      const joinUrl = `${protocol}://${host}/?pin=${pin}`;
      const qrDataUrl = await QRCode.toDataURL(joinUrl, { width: 260, margin: 1 });

      rooms[pin] = {
        pin,
        hostId: socket.id,
        quizTitle: selectedQuiz.title,
        questions: selectedQuiz.questions,
        state: "lobby",
        players: {},
        currentIndex: -1,
        questionStartTime: 0,
        timer: null
      };

      socket.join(pin);
      socket.emit("room_created", {
        pin,
        qrDataUrl,
        joinUrl,
        quizTitle: selectedQuiz.title,
        totalQuestions: selectedQuiz.questions.length
      });
      io.to(room.hostId || pin).emit("player_list_update", []);
    } catch (err) {
      console.error("create_room error:", err);
      socket.emit("join_error", "ไม่สามารถสร้างห้องได้");
    }
  });

  socket.on("join_room", ({ pin, nickname } = {}) => {
    const cleanPin = String(pin || "").trim();
    const cleanName = String(nickname || "").trim().slice(0, 24);
    const room = rooms[cleanPin];

    if (!room) return socket.emit("join_error", "ไม่พบรหัสห้องนี้ กรุณาตรวจสอบอีกครั้ง");
    if (room.state !== "lobby") return socket.emit("join_error", "เกมนี้เริ่มไปแล้ว");
    if (!cleanName) return socket.emit("join_error", "กรุณาใส่ชื่อเล่นก่อนเข้าห้อง");

    room.players[socket.id] = {
      id: socket.id,
      nickname: cleanName,
      score: 0,
      lastAnswered: false,
      lastCorrect: false,
      lastGained: 0
    };

    socket.join(cleanPin);
    socket.data.pin = cleanPin;
    socket.emit("joined_room", { pin: cleanPin, nickname: cleanName });

    io.to(room.hostId).emit("player_list_update", getSortedPlayers(room));
  });

  socket.on("start_game", ({ pin } = {}) => {
    const room = rooms[pin] || rooms[socket.data.pin];
    if (!room || room.hostId !== socket.id) return;
    room.currentIndex = -1;
    advanceQuestion(room.pin);
  });

  socket.on("next_question", ({ pin } = {}) => {
    const room = rooms[pin] || rooms[socket.data.pin];
    if (!room || room.hostId !== socket.id) return;
    if (room.state === "question") {
      finishQuestion(room.pin);
    } else {
      advanceQuestion(room.pin);
    }
  });

  socket.on("player_answer", ({ pin, answer } = {}) => {
    const cleanPin = String(pin || socket.data.pin || "").trim();
    const room = rooms[cleanPin];
    if (!room || room.state !== "question") return;

    const player = room.players[socket.id];
    if (!player || player.lastAnswered) return;

    const qData = room.questions[room.currentIndex];
    const limitSec = Math.max(5, Number(qData.timeLimit) || 15);
    const elapsedSec = (Date.now() - room.questionStartTime) / 1000;
    const isCorrect = Number(answer) === Number(qData.answer);
    const gained = calculateScore(isCorrect, elapsedSec, limitSec, Number(qData.points) || 1000);

    player.lastAnswered = true;
    player.lastCorrect = isCorrect;
    player.lastGained = gained;
    player.score += gained;

    const total = Object.keys(room.players).length;
    const count = Object.values(room.players).filter(p => p.lastAnswered).length;
    io.to(room.hostId).emit("answer_count_update", { count, total });

    if (total > 0 && count === total) {
      finishQuestion(cleanPin);
    }
  });

  socket.on("disconnect", () => {
    const pin = socket.data.pin;
    if (pin && rooms[pin] && rooms[pin].players[socket.id]) {
      delete rooms[pin].players[socket.id];
      if (rooms[pin].state === "lobby") {
        io.to(rooms[pin].hostId).emit("player_list_update", getSortedPlayers(rooms[pin]));
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
  console.log(`Admin (จัดการคำถาม): http://localhost:${PORT}/admin`);
  console.log(`Host  (เปิดห้องเกม):   http://localhost:${PORT}/host`);
  console.log(`Player (ผู้เล่น):      http://localhost:${PORT}/`);
});
