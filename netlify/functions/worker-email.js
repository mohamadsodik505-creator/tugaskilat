const crypto = require('node:crypto');
const nodemailer = require('nodemailer');

exports.handler = async event => {
  try {
    if (event.httpMethod !== 'POST') {
      return json(405, { success: false, message: 'Method tidak diizinkan.' });
    }

    requireEnvironment();
    const user = await authenticateUser(getBearerToken(event.headers || {}));
    if (!user?.id || !user.email) {
      return json(401, { success: false, message: 'Sesi login diperlukan.' });
    }

    const action = event.queryStringParameters?.action;
    const body = parseBody(event.body);

    if (action === 'send-verification') {
      return await sendVerificationCode(user);
    }
    if (action === 'begin-email-change') {
      return await beginEmailChange(user, body);
    }
    if (action === 'resend') {
      return await resendCode(user);
    }
    if (action === 'verify-code') {
      return await verifyCode(user, body.code);
    }
    if (action === 'finalize-email-change') {
      return await finalizeEmailChange(user, body.email);
    }

    return json(404, { success: false, message: 'Aksi email tidak ditemukan.' });
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) {
      console.error('[WORKER EMAIL] Request failed:', error.message);
    }
    return json(statusCode, {
      success: false,
      message: statusCode >= 500 ? 'Layanan verifikasi email sedang bermasalah.' : error.message
    });
  }
};

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function sendVerificationCode(user) {
  const worker = await getWorker(user.id);
  if (worker.status === 'suspended') {
    throw new HttpError(403, 'Akun ditangguhkan. Hubungi admin untuk bantuan.');
  }
  if (worker.status === 'active') {
    return json(200, { success: true, already_verified: true, status: worker.status });
  }

  const challenge = await issueChallenge(user.id, 'verify', 'verify', null);
  await sendEmail(challenge.email, challenge.code, 'Verifikasi alamat email');
  return json(200, {
    success: true,
    stage: 'verify',
    expires_in: 300,
    message: 'Kode verifikasi telah dikirim ke alamat email akun.'
  });
}

async function beginEmailChange(user, body) {
  const newEmail = normalizeEmail(body.email);
  if (!isValidEmail(newEmail)) {
    throw new HttpError(400, 'Masukkan alamat email yang valid.');
  }
  if (newEmail === normalizeEmail(user.email)) {
    throw new HttpError(400, 'Alamat email baru sama dengan alamat saat ini.');
  }

  const worker = await getWorker(user.id);
  if (worker.status === 'suspended') {
    throw new HttpError(403, 'Akun ditangguhkan. Hubungi admin untuk bantuan.');
  }
  if (!['active', 'pending'].includes(worker.status)) {
    throw new HttpError(403, 'Status akun worker tidak mengizinkan perubahan email.');
  }

  const stage = worker.email_change_count < 2 ? 'new' : 'old';
  if (stage === 'new') {
    if (typeof body.password !== 'string' || body.password.length < 1) {
      throw new HttpError(400, 'Masukkan kata sandi saat ini untuk mengamankan perubahan email.');
    }
    await verifyCurrentPassword(user.email, body.password);
  }

  const challenge = await issueChallenge(user.id, 'change', stage, newEmail);
  await sendEmail(
    challenge.email,
    challenge.code,
    stage === 'old' ? 'Konfirmasi perubahan alamat email' : 'Verifikasi alamat email baru'
  );
  return json(200, {
    success: true,
    stage,
    expires_in: 300,
    message: stage === 'old'
      ? 'Kode konfirmasi dikirim ke email saat ini.'
      : 'Kode verifikasi dikirim ke email baru.'
  });
}

async function resendCode(user) {
  const code = generateCode();
  const challenge = await serviceRpc('resend_worker_email_otp', {
    p_user_id: user.id,
    p_code_hash: hashCode(user.id, code)
  });
  await sendEmail(challenge.email, code, emailSubject(challenge));
  return json(200, {
    success: true,
    stage: challenge.stage,
    expires_in: 300,
    message: 'Kode verifikasi baru telah dikirim.'
  });
}

async function verifyCode(user, rawCode) {
  const code = String(rawCode || '');
  if (!/^[0-9]{6}$/.test(code)) {
    throw new HttpError(400, 'Kode verifikasi harus terdiri dari 6 digit.');
  }

  const result = await serviceRpc('verify_worker_email_otp', {
    p_user_id: user.id,
    p_code_hash: hashCode(user.id, code)
  });
  if (!result.success) {
    return json(200, result);
  }

  if (result.purpose === 'verify') {
    await confirmAuthEmail(user.id, user.email);
    const activated = await serviceRpc('activate_worker_after_email_verification', {
      p_user_id: user.id
    });
    return json(200, { ...activated, success: true, purpose: 'verify' });
  }

  if (result.purpose === 'change' && result.stage === 'old') {
    const challenge = await issueChallenge(user.id, 'change', 'new', result.new_email);
    await sendEmail(challenge.email, challenge.code, 'Verifikasi alamat email baru');
    return json(200, {
      success: true,
      purpose: 'change',
      stage: 'new',
      expires_in: 300,
      message: 'Email lama terkonfirmasi. Kode berikutnya dikirim ke email baru.'
    });
  }

  if (result.purpose === 'change' && result.stage === 'new') {
    await updateAuthEmail(user.id, result.new_email);
    try {
      const completed = await serviceRpc('complete_worker_email_change', {
        p_user_id: user.id,
        p_new_email: result.new_email
      });
      return json(200, {
        ...completed,
        success: true,
        email: result.new_email,
        message: 'Alamat email berhasil diperbarui.'
      });
    } catch (error) {
      console.error('[WORKER EMAIL] Profile sync pending after Auth email update:', error.message);
      return json(503, {
        success: false,
        email_updated: true,
        email: result.new_email,
        message: 'Email login sudah diperbarui, tetapi sinkronisasi profil tertunda. Silakan coba sinkronkan kembali.'
      });
    }
  }

  throw new HttpError(409, 'Tahap verifikasi email sudah tidak berlaku. Mulai ulang prosesnya.');
}

async function finalizeEmailChange(user, rawEmail) {
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email) || normalizeEmail(user.email) !== email) {
    throw new HttpError(409, 'Email login belum cocok dengan perubahan yang menunggu sinkronisasi.');
  }
  const completed = await serviceRpc('complete_worker_email_change', {
    p_user_id: user.id,
    p_new_email: email
  });
  return json(200, {
    ...completed,
    success: true,
    email,
    message: 'Sinkronisasi alamat email selesai.'
  });
}

function requireEnvironment() {
  const names = [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'WORKER_EMAIL_OTP_SECRET',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS'
  ];
  const missing = names.filter(name => !process.env[name]);
  if (missing.length) {
    console.error('[WORKER EMAIL] Missing environment configuration:', missing);
    throw new HttpError(503, 'Konfigurasi verifikasi email belum lengkap.');
  }
  if (Buffer.byteLength(process.env.WORKER_EMAIL_OTP_SECRET, 'utf8') < 32) {
    throw new HttpError(503, 'Konfigurasi verifikasi email belum lengkap.');
  }
}

function getBearerToken(headers) {
  const authorization = headers.authorization || headers.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) throw new HttpError(401, 'Sesi login diperlukan.');
  return match[1];
}

async function authenticateUser(accessToken) {
  const response = await fetch(`${baseUrl()}/auth/v1/user`, {
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`
    }
  });
  if (!response.ok) throw new HttpError(401, 'Sesi login tidak valid.');
  return response.json();
}

async function getWorker(userId) {
  const response = await fetch(
    `${baseUrl()}/rest/v1/workers?id=eq.${encodeURIComponent(userId)}&select=status,email_change_count`,
    serviceHeaders()
  );
  if (!response.ok) throw new HttpError(502, 'Status akun worker tidak dapat diperiksa.');
  const rows = await response.json();
  if (!Array.isArray(rows) || !rows[0]) {
    throw new HttpError(404, 'Data worker tidak ditemukan.');
  }
  return {
    status: String(rows[0].status || '').toLowerCase(),
    email_change_count: Number(rows[0].email_change_count) || 0
  };
}

async function issueChallenge(userId, purpose, stage, newEmail) {
  const code = generateCode();
  const challenge = await serviceRpc('issue_worker_email_otp', {
    p_user_id: userId,
    p_purpose: purpose,
    p_stage: stage,
    p_new_email: newEmail,
    p_code_hash: hashCode(userId, code)
  });
  return { ...challenge, code };
}

function generateCode() {
  return crypto.randomInt(0, 1000000).toString().padStart(6, '0');
}

function hashCode(userId, code) {
  return crypto.createHmac('sha256', process.env.WORKER_EMAIL_OTP_SECRET)
    .update(`${userId}:${code}`)
    .digest('hex');
}

async function verifyCurrentPassword(email, password) {
  const response = await fetch(`${baseUrl()}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email, password })
  });
  if (!response.ok) {
    throw new HttpError(401, 'Kata sandi saat ini tidak cocok.');
  }
}

async function confirmAuthEmail(userId, email) {
  return updateAuthUser(userId, { email, email_confirm: true });
}

async function updateAuthEmail(userId, email) {
  return updateAuthUser(userId, { email, email_confirm: true });
}

async function updateAuthUser(userId, update) {
  const response = await fetch(
    `${baseUrl()}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PUT',
      ...serviceHeaders(),
      body: JSON.stringify(update)
    }
  );
  const text = await response.text();
  if (!response.ok) {
    if (response.status === 422 || response.status === 409) {
      throw new HttpError(409, 'Alamat email ini tidak tersedia. Periksa kembali alamatnya.');
    }
    throw new HttpError(502, 'Alamat email tidak dapat diperbarui.');
  }
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function serviceRpc(name, body) {
  const response = await fetch(`${baseUrl()}/rest/v1/rpc/${name}`, {
    method: 'POST',
    ...serviceHeaders(),
    body: JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok) {
    let message = '';
    try {
      message = String(JSON.parse(text).message || '');
    } catch {
      message = text;
    }
    if (message.includes('Batas pengiriman kode')) {
      throw new HttpError(429, message);
    }
    if (response.status === 429 || message.includes('Tunggu sebelum')) {
      throw new HttpError(429, 'Tunggu sebentar sebelum meminta kode baru.');
    }
    if (message.includes('Alamat email') || message.includes('Kata sandi')) {
      throw new HttpError(400, message);
    }
    throw new HttpError(400, 'Permintaan verifikasi email tidak dapat diproses.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Respons verifikasi email tidak valid.');
  }
}

async function sendEmail(email, code, subject) {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  const safeSubject = subject.replace(/[<>&"]/g, '');
  await transporter.sendMail({
    from: process.env.MAIL_FROM || `TugasKilat <${process.env.SMTP_USER}>`,
    to: email,
    subject: `TugasKilat - ${safeSubject}`,
    text: `Kode verifikasi Anda: ${code}\nBerlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
    html: `<div style="font-family:Arial,sans-serif;background:#111;color:#f5f5f5;padding:24px"><strong style="font-size:20px">Tugas<span style="color:#f97316">Kilat</span></strong><p>${escapeHtml(safeSubject)}</p><p style="font-size:28px;font-weight:bold;letter-spacing:8px">${escapeHtml(code)}</p><p>Kode berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.</p></div>`
  });
}

function emailSubject(challenge) {
  if (challenge.purpose === 'verify') return 'Verifikasi alamat email';
  return challenge.stage === 'old'
    ? 'Konfirmasi perubahan alamat email'
    : 'Verifikasi alamat email baru';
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

function baseUrl() {
  return process.env.SUPABASE_URL.replace(/\/$/, '');
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function parseBody(body) {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Format request tidak valid.');
  }
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}
