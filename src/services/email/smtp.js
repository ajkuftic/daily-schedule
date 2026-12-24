'use strict';

const nodemailer = require('nodemailer');

/**
 * Send email via SMTP.
 *
 * credentials: {
 *   host:     'smtp.fastmail.com',
 *   port:     465,
 *   secure:   true,
 *   user:     'user@fastmail.com',
 *   password: 'app-password',
 *   from:     'user@fastmail.com',  // defaults to user if omitted
 * }
 */
async function sendSMTP({ credentials, to, subject, htmlBody, textBody, fromName, attachments = [], cc }) {
  const port   = credentials.port || 587;
  const secure = port === 465;       // 465 = implicit SSL, 587/25 = STARTTLS

  const transport = nodemailer.createTransport({
    host:       credentials.host,
    port,
    secure,
    requireTLS: !secure,             // force STARTTLS upgrade on port 587
    auth: {
      user: credentials.user,
      pass: credentials.password,
    },
  });

  const from = credentials.from || credentials.user;

  const info = await transport.sendMail({
    from:        { name: fromName, address: from },
    to,
    cc,
    subject,
    html:        htmlBody || undefined,
    text:        textBody || undefined,
    attachments: attachments.map(a => ({
      filename:    a.filename,
      content:     a.buffer,
      contentType: 'application/pdf',
    })),
  });

  return info;
}

module.exports = { sendSMTP };
