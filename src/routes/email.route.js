const nodemailer = require("nodemailer");
const express    = require("express");
const router     = express.Router();
const mongoose = require("mongoose");

// Import Email model
const Email = require("../models/Email");
const Attachment = require("../models/Attachment");

// ── Resolve credentials, supporting either EMAIL_* or SMTP_* naming ──
const RESOLVED_USER    = process.env.EMAIL_USER    || process.env.SMTP_USER;
const RESOLVED_PASS    = process.env.EMAIL_PASS    || process.env.SMTP_PASS;
const RESOLVED_SERVICE = process.env.EMAIL_SERVICE || process.env.SMTP_SERVICE;
const RESOLVED_HOST    = process.env.EMAIL_HOST    || process.env.SMTP_HOST || 'smtp.gmail.com';
const RESOLVED_PORT    = process.env.EMAIL_PORT    || process.env.SMTP_PORT || 587;
const RESOLVED_SECURE  = (process.env.EMAIL_SECURE ?? process.env.SMTP_SECURE) === 'true'
  || String(RESOLVED_PORT) === '465';

// ── Configure Nodemailer Transporter (built once, reused for every send) ──
const createTransporter = () => {
  const commonTimeouts = {
    connectionTimeout: 10000, 
    greetingTimeout: 10000,   
    socketTimeout: 15000,     
  };

  if (RESOLVED_SERVICE === 'gmail' || !RESOLVED_SERVICE) {
    return nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: RESOLVED_USER,
        pass: RESOLVED_PASS,
      },
      ...commonTimeouts,
    });
  }

  return nodemailer.createTransport({
    host: RESOLVED_HOST,
    port: Number(RESOLVED_PORT),
    secure: RESOLVED_SECURE,
    auth: {
      user: RESOLVED_USER,
      pass: RESOLVED_PASS,
    },
    ...commonTimeouts,
  });
};

const transporter = createTransporter();

transporter.verify((err) => {
  if (err) {
    console.error('❌ Email transporter verification failed:', err.message);
    console.error('   Check EMAIL_USER/EMAIL_PASS (or SMTP_USER/SMTP_PASS) in your .env file.');
  } else {
    console.log('✅ Email transporter is ready to send messages');
  }
});

// ── Helper: Send email with attachments ──
const sendEmailWithAttachments = async (to, subject, body, attachments = []) => {
  if (!RESOLVED_USER || !RESOLVED_PASS) {
    throw new Error(
      'Email credentials are not configured on the server (EMAIL_USER/EMAIL_PASS or SMTP_USER/SMTP_PASS missing in .env)'
    );
  }

  const mailOptions = {
    from: `"CRM App" <${RESOLVED_USER}>`,
    to: to,
    subject: subject,
    html: body.replace(/\n/g, '<br>'),
    attachments: []
  };

  if (attachments && attachments.length > 0) {
    console.log(`📎 Processing ${attachments.length} attachments...`);

    for (const att of attachments) {
      try {
        if (att.source === 'saved' && att.id) {
          const savedAtt = await Attachment.findOne({
            _id: att.id,
            isDeleted: false
          });

          if (savedAtt && savedAtt.filePath) {
            const fs = require('fs');
            if (fs.existsSync(savedAtt.filePath)) {
              mailOptions.attachments.push({
                filename: savedAtt.originalName || savedAtt.fileName,
                path: savedAtt.filePath
              });
              console.log(`✅ Added saved attachment: ${savedAtt.originalName}`);
            } else {
              console.warn(`⚠️ Saved attachment file missing on disk: ${savedAtt.filePath}`);
            }
          }
        } else if (att.content) {
          const fileExtension = att.name ? att.name.split('.').pop() : 'file';
          const contentType = att.type || 'application/octet-stream';

          mailOptions.attachments.push({
            filename: att.name || `attachment.${fileExtension}`,
            content: Buffer.from(att.content, 'base64'),
            contentType: contentType
          });
          console.log(`✅ Added uploaded attachment: ${att.name}`);
        } else if (att.url) {
          mailOptions.attachments.push({
            filename: att.name || 'file',
            path: att.url
          });
          console.log(`✅ Added URL attachment: ${att.name}`);
        }
      } catch (attError) {
        console.error(`❌ Error processing attachment:`, attError);
      }
    }
  }

  const info = await transporter.sendMail(mailOptions);
  return info;
};

// ── Send email with attachments ──
router.post("/send-with-attachments", async (req, res) => {
  try {
    console.log('📧 Received email request:', {
      body: req.body,
      hasAttachments: !!req.body.attachments,
      attachmentCount: req.body.attachments?.length || 0
    });

    const { to, subject, body, attachments = [] } = req.body;

    if (!to) return res.status(400).json({ success: false, error: 'Recipient (to) is required' });
    if (!subject) return res.status(400).json({ success: false, error: 'Subject is required' });
    if (!body) return res.status(400).json({ success: false, error: 'Email body is required' });

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const recipientsList = to.split(',').map(email => email.trim());
    const invalidEmails = recipientsList.filter(email => !emailRegex.test(email));

    if (invalidEmails.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Invalid email address(es): ${invalidEmails.join(', ')}`
      });
    }

    const info = await sendEmailWithAttachments(to, subject, body, attachments || []);

    const email = new Email({
      subject,
      body,
      from: RESOLVED_USER,
      to,
      status: "Sent",
      attachments: attachments.map(a => a.name).join(', '),
      attachmentCount: attachments.length
    });
    await email.save();

    res.json({
      success: true,
      message: 'Email sent successfully',
      data: {
        _id: email._id, // ✅ Returns the DB ID to the frontend
        messageId: info.messageId,
        to,
        subject,
        attachmentsCount: attachments.length
      }
    });

  } catch (error) {
    console.error('❌ Send email error:', error);
    let errorMessage = error.message || 'Failed to send email';
    if (error.code === 'ETIMEDOUT' || error.code === 'ESOCKET') {
      errorMessage = 'Could not connect to the mail server (timed out). Check host/port and firewall/network settings.';
    } else if (error.code === 'EAUTH' || error.responseCode === 535) {
      errorMessage = 'Mail server rejected the credentials. If using Gmail, make sure you are using an App Password.';
    }

    res.status(500).json({
      success: false,
      error: errorMessage,
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// ── Simple email send ──
router.post("/send", async (req, res) => {
  try {
    console.log('📧 Sending simple email...');
    const { to, subject, body } = req.body;

    if (!to || !subject || !body) {
      return res.status(400).json({
        success: false,
        error: 'To, subject, and body are required'
      });
    }

    const info = await sendEmailWithAttachments(to, subject, body, []);
    console.log('✅ Email sent:', info.messageId);

    let newEmailId = null;
    try {
      const email = new Email({
        subject: subject,
        body: body,
        from: RESOLVED_USER,
        to: to,
        status: "Sent"
      });
      await email.save();
      newEmailId = email._id;
    } catch (dbError) {
      console.error('Failed to save email to database:', dbError);
    }

    res.json({
      success: true,
      message: 'Email sent successfully',
      data: { 
        _id: newEmailId, // ✅ Returns the DB ID to the frontend
        messageId: info.messageId 
      }
    });

  } catch (error) {
    console.error('❌ Send email error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to send email',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// ── Get email history ──
router.get("/history", async (req, res) => {
  try {
    const emails = await Email.find().sort({ createdAt: -1 }).limit(50);
    res.json({
      success: true,
      data: emails
    });
  } catch (error) {
    console.error('Error fetching email history:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch email history'
    });
  }
});

module.exports = router;