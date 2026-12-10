function renderOtpEmail({ preheader, title, intro, code, details = [], footerNote }) {
  const safeDetails = details.map(({ label, value }) => `
    <tr>
      <td style="padding:12px 0;border-bottom:1px solid #e5e7eb;color:#6b7280;font-size:13px">${escapeHtml(label)}</td>
      <td align="right" style="padding:12px 0;border-bottom:1px solid #e5e7eb;color:#111827;font-size:13px;font-weight:700">${escapeHtml(value)}</td>
    </tr>
  `).join('');
  const detailsHtml = details.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:22px"><tbody>${safeDetails}</tbody></table>`
    : '';
  const detailsText = details.map(({ label, value }) => `${label}: ${value}`);

  return {
    text: [
      'TUGASKILAT | KEAMANAN AKUN',
      title,
      intro,
      '',
      `KODE OTP: ${code}`,
      'Berlaku selama 5 menit.',
      ...detailsText,
      '',
      footerNote
    ].join('\n'),
    html: `<!doctype html>
<html lang="id">
  <body style="margin:0;background:#f3f4f6;color:#111827;font-family:Arial,Helvetica,sans-serif">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f4f6;padding:28px 12px">
      <tbody>
        <tr>
          <td align="center">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden;background:#ffffff">
              <tbody>
                <tr>
                  <td style="background:#111827;padding:22px 28px">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                      <tbody>
                        <tr>
                          <td style="color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-.5px">Tugas<span style="color:#facc15">Kilat</span></td>
                          <td align="right" style="color:#d1d5db;font-size:10px;font-weight:700;letter-spacing:1.4px">KEAMANAN AKUN</td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td style="padding:30px 28px 12px">
                    <p style="margin:0 0 8px;color:#a16207;font-size:11px;font-weight:700;letter-spacing:1.5px">VERIFIKASI SEKALI PAKAI</p>
                    <h1 style="margin:0;color:#111827;font-size:24px;line-height:1.3">${escapeHtml(title)}</h1>
                    <p style="margin:14px 0 0;color:#4b5563;font-size:15px;line-height:1.7">${escapeHtml(intro)}</p>
                  </td>
                </tr>
                <tr>
                  <td style="padding:18px 28px 8px">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #facc15;border-radius:12px;background:#fef9c3">
                      <tbody>
                        <tr>
                          <td align="center" style="padding:20px 16px">
                            <p style="margin:0 0 10px;color:#854d0e;font-size:10px;font-weight:700;letter-spacing:1.8px">KODE OTP</p>
                            <p style="margin:0;color:#111827;font-family:Arial,Helvetica,sans-serif;font-size:32px;font-weight:800;letter-spacing:8px">${escapeHtml(code)}</p>
                            <p style="margin:12px 0 0;color:#713f12;font-size:12px;font-weight:700">Berlaku selama 5 menit</p>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                    ${detailsHtml}
                  </td>
                </tr>
                <tr>
                  <td style="padding:18px 28px 28px">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-left:4px solid #facc15;background:#fffbeb">
                      <tbody>
                        <tr>
                          <td style="padding:12px 14px;color:#78350f;font-size:13px;line-height:1.6">${escapeHtml(footerNote)}</td>
                        </tr>
                      </tbody>
                    </table>
                    <p style="margin:22px 0 0;color:#9ca3af;font-size:11px;line-height:1.6">Email otomatis dari TugasKilat. Mohon jangan membalas email ini.</p>
                  </td>
                </tr>
              </tbody>
            </table>
          </td>
        </tr>
      </tbody>
    </table>
  </body>
</html>`
  };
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

module.exports = { renderOtpEmail };
