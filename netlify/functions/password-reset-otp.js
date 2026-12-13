const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const { renderOtpEmail } = require('./otp-email-template');

const GENERIC_SEND_MESSAGE =
  'Jika alamat email terdaftar, kode verifikasi akan dikirim. Periksa kotak masuk dan folder spam.';

exports.handler = async event => {
  try {
    if (event.httpMethod !== 'POST') {
      return json(405, { success: false, message: 'Method tidak diizinkan.' });
    }

    requireEnvironment();
    const action = event.queryStringParameters?.action;
    const body = parseBody(event.body);
    const email = normalizeEmail(body.email);

    if (!isValidEmail(email)) {
      throw new HttpError(400, 'Masukkan alamat email yang valid.');
    }

    if (action === 'send') {
      return await sendResetCode(email);
    }
    if (action === 'reset') {
      return await resetPassword(email, body);
    }

    return json(404, { success: false, message: 'Aksi pemulihan tidak ditemukan.' });
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) {
      console.error('[PASSWORD RESET] Request failed:', error.message);
    }
    return json(statusCode, {
      success: false,
      message: statusCode >= 500
        ? 'Layanan pemulihan kata sandi sedang bermasalah. Coba lagi nanti.'
        : error.message
    });
  }
};

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function sendResetCode(email) {
  const code = generateCode();
  const challenge = await serviceRpc('issue_password_reset_otp', {
    p_email: email,
    p_code_hash: hashCode(email, code)
  });

  if (challenge.issued === true) {
    try {
      await sendOtpEmail(challenge.email, code);
    } catch (error) {
      // Keep the response identical for known and unknown emails.
      console.error('[PASSWORD RESET] OTP email delivery failed:', error.message);
    }
  }

  return json(202, { success: true, message: GENERIC_SEND_MESSAGE });
}

async function resetPassword(email, body) {
  const code = String(body.code || '');
  const password = body.password;

  if (!/^[0-9]{6}$/.test(code)) {
    throw new HttpError(400, 'Kode OTP harus terdiri dari 6 digit.');
  }
  if (typeof password !== 'string' || password.length < 6 || password.length > 72) {
    throw new HttpError(400, 'Kata sandi baru harus terdiri dari 6 sampai 72 karakter.');
  }

  const result = await serviceRpc('consume_password_reset_otp', {
    p_email: email,
    p_code_hash: hashCode(email, code)
  });
  if (result.verified !== true || !isUuid(result.user_id)) {
    throw new HttpError(400, 'Kode OTP tidak valid, sudah dipakai, atau kedaluwarsa. Minta kode baru.');
  }

  await updateAuthPassword(result.user_id, password);
  return json(200, {
    success: true,
    message: 'Kata sandi berhasil diperbarui. Silakan masuk dengan kata sandi baru.'
  });
}

function requireEnvironment() {
  const names = [
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'WORKER_EMAIL_OTP_SECRET',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS'
  ];
  const missing = names.filter(name => !process.env[name]);
  if (missing.length || Buffer.byteLength(process.env.WORKER_EMAIL_OTP_SECRET || '', 'utf8') < 32) {
    console.error('[PASSWORD RESET] Missing or invalid environment configuration:', missing);
    throw new HttpError(503, 'Konfigurasi pemulihan kata sandi belum lengkap.');
  }
}

async function sendOtpEmail(email, code) {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  const message = renderOtpEmail({
    preheader: 'Kode OTP untuk pemulihan kata sandi TugasKilat.',
    title: 'Atur ulang kata sandi',
    intro: 'Gunakan kode sekali pakai ini untuk memverifikasi permintaan pemulihan akun Anda.',
    code,
    footerNote: 'Jika Anda tidak meminta pemulihan kata sandi, abaikan email ini. Jangan bagikan kode OTP kepada siapa pun.'
  });

  await transporter.sendMail({
    from: process.env.MAIL_FROM || `TugasKilat <${process.env.SMTP_USER}>`,
    to: email,
    subject: 'TugasKilat - Kode pemulihan kata sandi',
    text: message.text,
    html: message.html
  });
}

async function updateAuthPassword(userId, password) {
  const response = await fetch(
    `${baseUrl()}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PUT',
      ...serviceHeaders(),
      body: JSON.stringify({ password })
    }
  );
  if (!response.ok) {
    const statusCode = response.status === 422 ? 400 : 502;
    throw new HttpError(
      statusCode,
      statusCode === 400
        ? 'Kata sandi belum memenuhi ketentuan keamanan.'
        : 'Kata sandi belum dapat diperbarui. Minta kode baru lalu coba lagi.'
    );
  }
}

async function serviceRpc(name, body) {
  let response;
  try {
    response = await fetch(`${baseUrl()}/rest/v1/rpc/${name}`, {
      method: 'POST',
      ...serviceHeaders(),
      body: JSON.stringify(body)
    });
  } catch (error) {
    throw new HttpError(503, `Supabase RPC ${name} gagal dihubungi: ${error.message}`);
  }

  const text = await response.text();
  if (!response.ok) {
    console.error('[PASSWORD RESET] Supabase RPC failed:', {
      rpc: name,
      status: response.status
    });
    throw new HttpError(503, 'Permintaan pemulihan tidak dapat diproses.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Respons pemulihan tidak valid.');
  }
}

function serviceHeaders() {
  return {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json'
    }
  };
}

function hashCode(email, code) {
  return crypto.createHmac('sha256', process.env.WORKER_EMAIL_OTP_SECRET)
    .update(`password-reset:${email}:${code}`)
    .digest('hex');
}

function generateCode() {
  return crypto.randomInt(0, 1000000).toString().padStart(6, '0');
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

function parseBody(body) {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Format request tidak valid.');
  }
}

function baseUrl() {
  return process.env.SUPABASE_URL.replace(/\/$/, '');
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    },
    body: JSON.stringify(body)
  };
}
