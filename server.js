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
        timeLimit: 15
      },
      {
        q: "ดาวเคราะห์ดวงใดในระบบสุริยะที่อยู่ใกล้ดวงอาทิตย์ที่สุด?",
        options: ["ดาวศุกร์", "โลก", "ดาวอังคาร", "ดาวพุธ"],
        answer: 3,
        timeLimit: 15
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
  const newQuiz = {
    id: "quiz-" + Date.now(),
    title: title.trim(),
    questions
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

app.get("/api/qr", async (req, res) => {
  const pin = (req.query.pin || "").trim();
  const protocol = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.get("host");
  const joinUrl = `${protocol}://${host}/?pin=${encodeURIComponent(pin)}`;

  try {
    const qrDataUrl = await QRCode.toDataURL(joinUrl, { width: 260, margin: 1 });
    res.json({ joinUrl, qrDataUrl });
  } catch (err) {
    res.status(500).json({ error: "ไม่สามารถสร้าง QR Code ได้" });
  }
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
    .map(p => ({ id: p.id, name: p.name, score: p.score }))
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

  io.to(room.hostId).emit("question_ended", {
    correctIndex: qData.answer,
    correctText: qData.options[qData.answer],
    leaderboard: leaderboard.slice(0, 5),
    isLastQuestion: room.currentIndex >= room.questions.length - 1
  });

  Object.values(room.players).forEach(p => {
    const rank = leaderboard.findIndex(item => item.id === p.id) + 1;
    io.to(p.id).emit("player_feedback", {
      answered: p.lastAnswered,
      isCorrect: p.lastCorrect,
      gained: p.lastGained,
      totalScore: p.score,
      rank
    });
  });
}

io.on("connection", socket => {
  socket.on("host_create_room", ({ quizId } = {}) => {
    const quizzes = loadQuizzes();
    const selectedQuiz = quizzes.find(q => q.id === quizId) || quizzes[0];
    if (!selectedQuiz || selectedQuiz.questions.length === 0) {
      return socket.emit("host_error", "ยังไม่มีชุดคำถาม กรุณาไปที่หน้า /admin เพื่อสร้างก่อน");
    }

    const pin = generatePin();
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
      quizTitle: selectedQuiz.title,
      totalQuestions: selectedQuiz.questions.length
    });
  });

  socket.on("player_join", ({ pin, name }) => {
    const cleanPin = (pin || "").trim();
    const cleanName = (name || "").trim().slice(0, 18);
    const room = rooms[cleanPin];

    if (!room) return socket.emit("join_error", "ไม่พบรหัสห้องนี้ กรุณาตรวจสอบอีกครั้ง");
    if (room.state !== "lobby") return socket.emit("join_error", "เกมนี้เริ่มไปแล้ว");
    if (!cleanName) return socket.emit("join_error", "กรุณาใส่ชื่อเล่นก่อนเข้าห้อง");

    room.players[socket.id] = {
      id: socket.id,
      name: cleanName,
      score: 0,
      lastAnswered: false,
      lastCorrect: false,
      lastGained: 0
    };

    socket.join(cleanPin);
    socket.data.pin = cleanPin;
    socket.emit("join_success", { pin: cleanPin, name: cleanName });

    io.to(room.hostId).emit("lobby_update", {
      players: Object.values(room.players).map(p => p.name)
    });
  });

  socket.on("host_next_question", ({ pin }) => {
    const room = rooms[pin];
    if (!room || room.hostId !== socket.id) return;

    room.currentIndex++;
    if (room.currentIndex >= room.questions.length) {
      room.state = "podium";
      io.to(pin).emit("game_over", { leaderboard: getSortedPlayers(room) });
      return;
    }

    room.state = "question";
    room.questionStartTime = Date.now();
    const qData = room.questions[room.currentIndex];

    Object.values(room.players).forEach(p => {
      p.lastAnswered = false;
      p.lastCorrect = false;
      p.lastGained = 0;
    });

    io.to(room.hostId).emit("show_question", {
      index: room.currentIndex,
      total: room.questions.length,
      q: qData.q,
      options: qData.options,
      timeLimit: qData.timeLimit,
      totalPlayers: Object.keys(room.players).length
    });

    socket.to(pin).emit("player_question", {
      index: room.currentIndex,
      total: room.questions.length,
      timeLimit: qData.timeLimit
    });

    clearTimeout(room.timer);
    room.timer = setTimeout(() => finishQuestion(pin), qData.timeLimit * 1000);
  });

  socket.on("player_answer", ({ choice }) => {
    const pin = socket.data.pin;
    const room = rooms[pin];
    if (!room || room.state !== "question") return;

    const player = room.players[socket.id];
    if (!player || player.lastAnswered) return;

    const qData = room.questions[room.currentIndex];
    const elapsedSec = (Date.now() - room.questionStartTime) / 1000;
    const isCorrect = choice === qData.answer;
    const gained = calculateScore(isCorrect, elapsedSec, qData.timeLimit, qData.points || 1000);

    player.lastAnswered = true;
    player.lastCorrect = isCorrect;
    player.lastGained = gained;
    player.score += gained;

    socket.emit("answer_received");

    const totalPlayers = Object.keys(room.players).length;
    const answeredCount = Object.values(room.players).filter(p => p.lastAnswered).length;
    io.to(room.hostId).emit("answer_count_update", { answeredCount, totalPlayers });

    if (totalPlayers > 0 && answeredCount === totalPlayers) {
      finishQuestion(pin);
    }
  });

  socket.on("disconnect", () => {
    const pin = socket.data.pin;
    if (pin && rooms[pin] && rooms[pin].players[socket.id]) {
      delete rooms[pin].players[socket.id];
      if (rooms[pin].state === "lobby") {
        io.to(rooms[pin].hostId).emit("lobby_update", {
          players: Object.values(rooms[pin].players).map(p => p.name)
        });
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
