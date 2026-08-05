const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const { Resend } = require("resend");

// Import Email model
const Email = require("../models/Email");
const Attachment = require("../models/Attachment");

// Initialize Resend with API Key
const resend = new Resend(process.env.RESEND_API_KEY);
const RESOLVED_USER = process.env.EMAIL_USER || process.env.SMTP_USER || "onboarding@resend.dev";

// ── Helper: Send email with attachments using Resend API ──
const sendEmailWithAttachments = async (to, subject, body, attachments = []) => {
  if (!process.env.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is missing in your environment variables.');
  }

  const formattedHtml = body.replace(/\n/g, '<br>');
  const resolvedAttachments = [];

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
              const fileBuffer = fs.readFileSync(savedAtt.filePath);
              resolvedAttachments.push({
                filename: savedAtt.originalName || savedAtt.fileName,
                content: fileBuffer
              });
              console.log(`✅ Added saved attachment: ${savedAtt.originalName}`);
            } else {
              console.warn(`⚠️ Saved attachment file missing on disk: ${savedAtt.filePath}`);
            }
          }
        } else if (att.content) {
          const fileExtension = att.name ? att.name.split('.').pop() : 'file';
          resolvedAttachments.push({
            filename: att.name || `attachment.${fileExtension}`,
            content: Buffer.from(att.content, 'base64')
          });
          console.log(`✅ Added uploaded attachment: ${att.name}`);
        } else if (att.url) {
          // Resend expects attachment content as buffer/path depending on implementation, 
          // but passing path or url can be mapped if supported, otherwise fetch it.
          resolvedAttachments.push({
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

  // Send via Resend HTTP API
  const { data, error } = await resend.emails.send({
    from: `CRM App <${RESOLVED_USER.includes('@') && !RESOLVED_USER.includes('gmail') ? RESOLVED_USER : 'onboarding@resend.dev'}>`,
    to: to.split(',').map(e => e.trim()),
    subject: subject,
    html: formattedHtml,
    attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
  });

  if (error) {
    throw new Error(error.message || 'Resend failed to send email');
  }

  return { messageId: data.id };
};

// Transporter verification mock for startup compatibility
console.log('✅ Resend API email service is ready to send messages');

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
        _id: email._id,
        messageId: info.messageId,
        to,
        subject,
        attachmentsCount: attachments.length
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
        _id: newEmailId,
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