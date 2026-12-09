const nodemailer = require('nodemailer');

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== 'POST') {
      return json(405, { success: false, message: 'Method tidak diizinkan.' });
    }

    requireEnvironment();

    const accessToken = getBearerToken(event.headers || {});
    const user = await authenticateUser(accessToken);
    if (!user?.id) {
      return json(401, { success: false, message: 'Sesi login diperlukan.' });
    }

    const action = event.queryStringParameters?.action ||
      String(event.path || '').split('/').filter(Boolean).pop();
    const body = parseBody(event.body);
    const withdrawId = body.withdraw_id;
    const code = body.code;

    if (!isUuid(withdrawId)) {
      return json(400, { success: false, message: 'ID transaksi tidak valid.' });
    }

    if (action === 'send') {
      let challenge;
      try {
        challenge = await issueOtp(withdrawId);
        if (challenge.worker_id !== user.id) {
          throw new HttpError(403, 'Transaksi bukan milik akun login.');
        }
        if (challenge.email !== user.email) {
          throw new HttpError(403, 'Email OTP tidak cocok dengan akun login.');
        }
        await sendOtpEmail(challenge);
      } catch (error) {
        await cancelOtp(withdrawId, error.message || 'Kode OTP gagal dibuat atau dikirim.');
        throw new HttpError(
          Number.isInteger(error.statusCode) ? error.statusCode : 502,
          'Kode OTP gagal dikirim. Withdraw dibatalkan dan saldo dikembalikan.'
        );
      }
      return json(200, {
        success: true,
        expires_in: 300,
        message: 'Kode verifikasi telah dikirim ke email terdaftar.'
      });
    }

    if (action === 'verify') {
      if (!/^[0-9]{6}$/.test(String(code || ''))) {
        return json(400, { success: false, message: 'Kode OTP harus 6 digit.' });
      }
      const owner = await getWithdrawalOwner(withdrawId);
      if (owner !== user.id) {
        return json(403, { success: false, message: 'Transaksi bukan milik akun login.' });
      }
      const result = await verifyOtp(withdrawId, String(code));
      if (!result.success) {
        if (result.failed) {
          return json(200, {
            success: false,
            failed: true,
            message: 'Kode salah terlalu sering. Withdraw dibatalkan dan saldo dikembalikan.'
          });
        }
        return json(200, {
          success: false,
          attempts_left: result.attempts_left,
          message: `Kode OTP salah. Percobaan tersisa ${result.attempts_left}.`
        });
      }

      await triggerQueueWorker();
      return json(200, {
        success: true,
        verified: true,
        withdraw_id: withdrawId,
        message: 'OTP berhasil. Withdraw masuk antrean pemrosesan.'
      });
    }

    return json(404, { success: false, message: 'Aksi OTP tidak ditemukan.' });
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) {
      console.error('[OTP WITHDRAW] Request failed:', error.message);
    }
    return json(statusCode, {
      success: false,
      message: statusCode === 500
        ? 'Terjadi kesalahan sistem OTP.'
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

function requireEnvironment() {
  const names = [
    'SUPABASE_URL',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS'
  ];
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length) {
    console.error('[OTP WITHDRAW] Missing SMTP/Supabase environment:', missing);
    throw new HttpError(503, `Konfigurasi OTP belum lengkap: ${missing.join(', ')}`);
  }
  if (!process.env.WITHDRAWAL_QUEUE_SECRET) {
    console.error('[OTP WITHDRAW] Missing queue environment:', ['WITHDRAWAL_QUEUE_SECRET']);
    throw new HttpError(503, 'Konfigurasi OTP belum lengkap: WITHDRAWAL_QUEUE_SECRET');
  }
  if (!process.env.DEPLOY_PRIME_URL && !process.env.URL) {
    console.error('[OTP WITHDRAW] Missing site URL environment');
    throw new HttpError(503, 'Konfigurasi OTP belum lengkap: DEPLOY_PRIME_URL/URL');
  }
}

function getBearerToken(headers) {
  const authorization = headers.authorization || headers.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) throw new HttpError(401, 'Sesi login diperlukan.');
  return match[1];
}

async function authenticateUser(accessToken) {
  const response = await fetch(
    `${process.env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`,
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    }
  );
  if (!response.ok) throw new HttpError(401, 'Sesi login tidak valid.');
  return response.json();
}

async function issueOtp(withdrawId) {
  return serviceRpc('issue_withdrawal_otp', { p_withdraw_id: withdrawId });
}

async function cancelOtp(withdrawId, reason) {
  try {
    await serviceRpc('cancel_withdrawal_otp', {
      p_withdraw_id: withdrawId,
      p_reason: reason
    });
  } catch (error) {
    console.error('[OTP WITHDRAW] Cancellation failed:', error.message);
  }
}

async function getWithdrawalOwner(withdrawId) {
  const response = await fetch(
    `${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/withdraw_requests?id=eq.${withdrawId}&select=worker_id`,
    {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`
      }
    }
  );
  if (!response.ok) throw new HttpError(502, 'Status transaksi tidak dapat diperiksa.');
  const rows = await response.json();
  return Array.isArray(rows) && rows[0] ? rows[0].worker_id : null;
}

async function verifyOtp(withdrawId, code) {
  return serviceRpc('verify_withdrawal_otp', {
    p_withdraw_id: withdrawId,
    p_code: code
  });
}

async function serviceRpc(rpcName, body) {
  const response = await fetch(
    `${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${rpcName}`,
    {
      method: 'POST',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }
  );
  const text = await response.text();
  if (!response.ok) {
    let rpcMessage = '';
    try {
      const rpcError = JSON.parse(text);
      rpcMessage = String(rpcError.message || rpcError.error || '');
    } catch {
      rpcMessage = text;
    }
    console.error('[OTP WITHDRAW] Supabase RPC failed:', {
      rpc: rpcName,
      status: response.status,
      message: rpcMessage
    });
    if (text.includes('Tunggu sebelum')) {
      throw new HttpError(429, 'Tunggu sebelum meminta OTP ulang.');
    }
    throw new HttpError(response.status === 404 ? 503 : 400,
      'Permintaan OTP tidak dapat diproses.');
  }
  return JSON.parse(text);
}

async function sendOtpEmail(challenge) {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });

  await transporter.sendMail({
    from: process.env.MAIL_FROM ||
      `Tugas Kilat Security <${process.env.SMTP_USER}>`,
    to: challenge.email,
    subject: 'Tugas Kilat - Kode Verifikasi Withdraw',
    text: `Kode verifikasi withdraw Anda: ${challenge.code}\nKode berlaku 5 menit.\nJangan bagikan kode ini kepada siapapun.`,
    html: `
      <p><strong>Tugas Kilat - Kode Verifikasi Withdraw</strong></p>
      <p>Kode Anda: <strong style="font-size:22px">${challenge.code}</strong></p>
      <p>Kode berlaku 5 menit. Jangan bagikan kode ini kepada siapapun.</p>
    `
  });
}

async function triggerQueueWorker() {
  const siteUrl = process.env.DEPLOY_PRIME_URL || process.env.URL;
  const response = await fetch(
    new URL('/.netlify/functions/okeconnect-queue-background', siteUrl),
    {
      method: 'POST',
      headers: { 'x-withdrawal-queue-secret': process.env.WITHDRAWAL_QUEUE_SECRET }
    }
  );
  if (response.status !== 202) {
    throw new HttpError(503, 'OTP valid, tetapi antrean belum dapat diproses.');
  }
}

function parseBody(body) {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Format request tidak valid.');
  }
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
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
