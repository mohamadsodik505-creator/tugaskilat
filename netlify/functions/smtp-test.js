const nodemailer = require('nodemailer');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method tidak diizinkan.' });
  }

  const required = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASS',
    'SMTP_TEST_TO',
    'SMTP_TEST_SECRET'
  ];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) {
    console.error('[SMTP TEST] Missing runtime environment variables:', missing);
    return json(503, { error: 'Konfigurasi SMTP belum lengkap.' });
  }

  const providedSecret = event.headers?.['x-smtp-test-secret'] ||
    event.headers?.['X-Smtp-Test-Secret'];
  if (!providedSecret || providedSecret !== process.env.SMTP_TEST_SECRET) {
    return json(401, { error: 'Secret tes SMTP tidak valid.' });
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });

  try {
    await transporter.verify();
    const info = await transporter.sendMail({
      from: process.env.MAIL_FROM ||
        `Tugas Kilat Security <${process.env.SMTP_USER}>`,
      to: process.env.SMTP_TEST_TO,
      subject: 'Tugas Kilat - Tes SMTP',
      text: 'Tes SMTP berhasil. Sistem email Tugas Kilat siap digunakan.',
      html: '<p><strong>Tugas Kilat</strong></p><p>Tes SMTP berhasil. Sistem email siap digunakan.</p>'
    });

    return json(200, {
      success: true,
      message: 'Email tes berhasil dikirim.',
      messageId: info.messageId || null
    });
  } catch (error) {
    console.error('[SMTP TEST] Delivery failed:', error.message);
    return json(502, { error: 'Pengiriman email tes gagal.' });
  }
};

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
