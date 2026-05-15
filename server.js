require('dotenv').config();
const express = require('express');
const cors = require('cors');
const trainsRouter = require('./routes/trains');

const app = express();
const PORT = process.env.PORT || 3001;

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
  : ['http://localhost:5173', 'http://localhost:4173'];

app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (curl, mobile apps) or matching origins
    if (!origin || allowedOrigins.some((o) => origin.startsWith(o))) return cb(null, true);
    cb(new Error(`CORS blocked: ${origin}`));
  }
}));
app.use(express.json());

app.use('/api/trains', trainsRouter);

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`Railway Gate backend running on http://localhost:${PORT}`);
  if (!process.env.RAIL_API_KEY || process.env.RAIL_API_KEY === 'your_api_key_here') {
    console.log('  [DEMO MODE] No RAIL_API_KEY set — using sample data');
  }
});
