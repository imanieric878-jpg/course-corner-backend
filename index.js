require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const VERSION = '2.0.0-PAYSTACK-SUPABASE';

// Enable CORS
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-paystack-signature']
}));

// Body Parsers (with rawBody capture for exact Paystack HMAC verification)
app.use(express.json({
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({ extended: true }));

// --- Supabase Client Setup ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
let supabase = null;

if (supabaseUrl && supabaseServiceKey) {
    supabase = createClient(supabaseUrl, supabaseServiceKey, {
        auth: { persistSession: false }
    });
    console.log('✅ Supabase initialized successfully.');
} else {
    console.warn('⚠️ Warning: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not configured.');
}

// --- Paystack Configuration ---
const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY;
if (!paystackSecretKey) {
    console.warn('⚠️ Warning: PAYSTACK_SECRET_KEY not set.');
}

// --- Option A: Package Tier Ranking & Security Helpers ---
const PACKAGE_RANK = {
    'calculate-cluster-points': 1,
    'courses-only': 2,
    'point-and-courses': 3,
    'bronze': 4,
    'silver': 5,
    'gold': 6
};

const SAFE_CODE_REGEX = /^[A-Z0-9_-]{6,64}$/;
const RE_VIEW_WINDOW_DAYS = Math.max(1, Number(process.env.RE_VIEW_WINDOW_DAYS) || 7);
const RE_VIEW_WINDOW_MS = RE_VIEW_WINDOW_DAYS * 24 * 60 * 60 * 1000;

function computeGradesHash(grades) {
    if (!grades || typeof grades !== 'object' || Array.isArray(grades)) return null;
    const entries = Object.entries(grades)
        .map(([k, v]) => [String(k).trim().toLowerCase(), String(v ?? '').trim().toUpperCase()])
        .filter(([k, v]) => k.length > 0 && v.length > 0)
        .sort((a, b) => a[0].localeCompare(b[0]));
    // Require at least 7 subjects so partial/empty payloads can never collide
    if (entries.length < 7) return null;
    const canonical = entries.map(([k, v]) => `${k}=${v}`).join('|');
    return crypto.createHash('sha256').update(canonical).digest('hex');
}

function getReViewExpiryMs(metadata) {
    if (!metadata) return null;
    if (metadata.re_view_expires_at) {
        const ts = Date.parse(metadata.re_view_expires_at);
        if (!Number.isNaN(ts)) return ts;
    }
    if (metadata.claimed_at) {
        const claimedTs = Date.parse(metadata.claimed_at);
        if (!Number.isNaN(claimedTs)) return claimedTs + RE_VIEW_WINDOW_MS;
    }
    return null;
}

function isCategoryAllowed(paidCategory, requestedCategory) {
    if (!requestedCategory) return true;
    const paidKey = String(paidCategory || '').trim().toLowerCase();
    const reqKey = String(requestedCategory || '').trim().toLowerCase();
    if (!paidKey) return false;
    if (paidKey === reqKey) return true;
    const paidRank = PACKAGE_RANK[paidKey];
    const reqRank = PACKAGE_RANK[reqKey];
    if (paidRank === undefined || reqRank === undefined) return false;
    return paidRank >= reqRank;
}

function safeEqualHex(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
    } catch {
        return false;
    }
}

// Atomic single-use claim in Supabase (prevents concurrent race conditions across serverless instances)
async function atomicClaimPayment(payment, reason, claimedBySession = null, gradesHash = null) {
    const nowMs = Date.now();
    const resolvedGradesHash = gradesHash || payment.metadata?.grades_hash || null;
    const updatedMetadata = {
        ...(payment.metadata || {}),
        claimed: true,
        claimed_by: reason,
        claimed_session: claimedBySession || payment.session_id || null,
        claimed_at: new Date(nowMs).toISOString(),
        re_view_expires_at: new Date(nowMs + RE_VIEW_WINDOW_MS).toISOString(),
        ...(resolvedGradesHash ? { grades_hash: resolvedGradesHash } : {})
    };

    const { data: claimedRows, error: claimError } = await supabase
        .from('payments')
        .update({
            metadata: updatedMetadata,
            updated_at: new Date().toISOString()
        })
        .eq('id', payment.id)
        .eq('status', 'completed')
        .or('metadata->>claimed.is.null,metadata->>claimed.eq.false')
        .select('*');

    if (claimError) {
        return { claimed: false, error: claimError, payment: null };
    }

    if (!claimedRows || claimedRows.length === 0) {
        return { claimed: false, alreadyClaimed: true, error: null, payment: null };
    }

    return { claimed: true, alreadyClaimed: false, error: null, payment: claimedRows[0] };
}

// Helper: Format Kenyan Phone Numbers
function formatKenyanPhone(phone) {
    if (!phone) return '';
    let cleaned = phone.toString().trim().replace(/[\s\-\(\)]/g, '');
    if (cleaned.startsWith('+254')) return cleaned;
    if (cleaned.startsWith('254')) return `+${cleaned}`;
    if (cleaned.startsWith('0')) return `+254${cleaned.substring(1)}`;
    if (cleaned.startsWith('7') || cleaned.startsWith('1')) return `+254${cleaned}`;
    return cleaned;
}

// ============================================================================
// API ROUTES
// ============================================================================

// 1. Initialize Payment / STK Push via Paystack
// Handles both /api/mpesa/stkpush (frontend compatibility) and /api/payment/initialize
const handlePaymentInit = async (req, res) => {
    try {
        const { phoneNumber, amount, category, email, grades } = req.body;

        if (!phoneNumber || !amount) {
            return res.status(400).json({ success: false, message: 'Phone number and amount are required.' });
        }

        const formattedPhone = formatKenyanPhone(phoneNumber);
        const numericPhone = formattedPhone.replace('+', '');
        const studentEmail = email || `${numericPhone}@student.course-corner.com`;
        const amountInCents = Math.round(Number(amount) * 100); // Paystack uses KES subunit (cents)
        const gradesHash = computeGradesHash(grades);

        // Unique reference
        const reference = `CC_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`.toUpperCase();
        const sessionId = req.body.sessionId || `sess_${reference}`;

        // SIMULATION / TEST MODE: Allows testing even before Paystack live keys are entered
        const isDemo = !paystackSecretKey || paystackSecretKey === 'demo' || paystackSecretKey.includes('your_key_here');
        if (isDemo) {
            console.log(`🧪 TEST MODE: Simulating payment approval for ${formattedPhone} (${amount} KES)...`);
            if (supabase) {
                await supabase.from('payments').insert({
                    reference,
                    session_id: sessionId,
                    phone_number: formattedPhone,
                    email: studentEmail,
                    amount: Number(amount),
                    currency: 'KES',
                    category: category || 'Course Calculator',
                    status: 'completed',
                    channel: 'test_simulation',
                    mpesa_receipt: `TEST_${Math.random().toString(36).substring(2, 9).toUpperCase()}`
                });
            }

            return res.json({
                success: true,
                data: {
                    reference,
                    checkoutRequestId: reference,
                    sessionId,
                    amount: Number(amount),
                    message: 'Test payment confirmed! Unlocking results...'
                }
            });
        }

        // FAIL-SAFE: Save pending payment record in Supabase BEFORE charging the user's phone.
        // If Supabase is paused or unreachable, abort immediately so no student is ever charged without a DB record.
        if (!supabase) {
            return res.status(503).json({
                success: false,
                message: 'Payment database is temporarily unavailable. Please try again shortly. You have not been charged.'
            });
        }

        const initialMetadata = {
            ...(gradesHash ? { grades_hash: gradesHash } : {})
        };

        const { error: preInsertError } = await supabase.from('payments').insert({
            reference,
            session_id: sessionId,
            phone_number: formattedPhone,
            email: studentEmail,
            amount: Number(amount),
            currency: 'KES',
            category: category || 'Course Calculator',
            status: 'pending',
            channel: 'mobile_money',
            metadata: initialMetadata
        });

        if (preInsertError) {
            console.error('Supabase Pre-Insert Error (aborting charge):', preInsertError.message);
            return res.status(503).json({
                success: false,
                message: 'Payment database is temporarily unavailable. Please try again shortly. You have not been charged.'
            });
        }

        let paystackResponseData = null;
        let authorizationUrl = null;

        // Attempt 1: Direct M-Pesa Mobile Money Charge (Prompts user's phone with STK push)
        try {
            console.log(`Initiating Paystack Mobile Money Charge for ${formattedPhone} (${amount} KES)...`);
            const chargeResponse = await axios.post(
                'https://api.paystack.co/charge',
                {
                    email: studentEmail,
                    amount: amountInCents,
                    currency: 'KES',
                    reference,
                    mobile_money: {
                        phone: formattedPhone,
                        provider: 'mpesa'
                    },
                    metadata: {
                        sessionId,
                        category: category || 'Course Calculator',
                        phoneNumber: formattedPhone
                    }
                },
                {
                    headers: {
                        Authorization: `Bearer ${paystackSecretKey}`,
                        'Content-Type': 'application/json'
                    }
                }
            );

            paystackResponseData = chargeResponse.data?.data;
            console.log('✅ Paystack Charge initiated successfully:', paystackResponseData?.status);
        } catch (chargeErr) {
            console.warn('Direct charge failed, falling back to transaction initialize:', chargeErr.response?.data?.message || chargeErr.message);

            try {
                // Fallback: Initialize standard transaction (provides Paystack checkout link/popup)
                const initResponse = await axios.post(
                    'https://api.paystack.co/transaction/initialize',
                    {
                        email: studentEmail,
                        amount: amountInCents,
                        currency: 'KES',
                        reference,
                        channels: ['mobile_money', 'card'],
                        callback_url: `${(process.env.FRONTEND_URL || 'https://course-corner-psi.vercel.app').replace(/\/$/, '')}/?payment=completed&ref=${reference}`,
                        metadata: {
                            sessionId,
                            category: category || 'Course Calculator',
                            phoneNumber: formattedPhone
                        }
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${paystackSecretKey}`,
                            'Content-Type': 'application/json'
                        }
                    }
                );

                paystackResponseData = initResponse.data?.data;
                authorizationUrl = paystackResponseData?.authorization_url;
            } catch (initErr) {
                await supabase
                    .from('payments')
                    .update({ status: 'failed', updated_at: new Date().toISOString() })
                    .eq('reference', reference);
                throw initErr;
            }
        }

        // Attach Paystack response metadata while preserving grades_hash
        const { error: metaUpdateError } = await supabase
            .from('payments')
            .update({
                metadata: {
                    ...initialMetadata,
                    paystackData: paystackResponseData
                },
                updated_at: new Date().toISOString()
            })
            .eq('reference', reference);

        if (metaUpdateError) {
            console.warn('Supabase metadata update warning:', metaUpdateError.message);
        }

        return res.json({
            success: true,
            data: {
                reference,
                checkoutRequestId: reference, // for frontend compatibility
                sessionId,
                amount: Number(amount),
                authorizationUrl: authorizationUrl || paystackResponseData?.authorization_url || null,
                message: 'M-Pesa payment prompt sent to your phone. Please check your screen and enter your PIN.'
            }
        });

    } catch (error) {
        const errorMsg = error.response?.data?.message || error.message || 'Payment initiation failed';
        console.error('Payment Init Error:', errorMsg);
        return res.status(500).json({ success: false, message: errorMsg });
    }
};

app.post('/api/mpesa/stkpush', handlePaymentInit);
app.post('/api/payment/initialize', handlePaymentInit);

// 2. Paystack Webhook Handler
// Handles both /api/paystack/webhook and /api/mpesa/callback
const handlePaystackWebhook = async (req, res) => {
    try {
        // Require Paystack HMAC SHA-512 signature (reject unsigned or forged requests)
        const signature = req.headers['x-paystack-signature'];
        const webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET || paystackSecretKey;

        if (!webhookSecret && !paystackSecretKey) {
            console.error('❌ Webhook secret not configured. Rejecting webhook request.');
            return res.status(500).send('Webhook secret not configured');
        }

        if (!signature || typeof signature !== 'string') {
            console.warn('⚠️ Missing x-paystack-signature header. Request rejected.');
            return res.status(401).send('Missing signature');
        }

        const checkSecret = (sec) => {
            if (!sec) return null;
            const hmac = crypto.createHmac('sha512', sec);
            if (req.rawBody) {
                hmac.update(req.rawBody);
            } else {
                hmac.update(JSON.stringify(req.body));
            }
            return hmac.digest('hex');
        };

        const hashPrimary = checkSecret(webhookSecret);
        const hashFallback = checkSecret(paystackSecretKey);

        if (!safeEqualHex(hashPrimary, signature) && !safeEqualHex(hashFallback, signature)) {
            console.warn('⚠️ Webhook signature mismatch. Request rejected.');
            return res.status(401).send('Invalid signature');
        }

        const event = req.body;
        console.log(`📩 Paystack Webhook Event: ${event.event} for Ref: ${event.data?.reference}`);

        // Log webhook in Supabase
        if (supabase) {
            await supabase.from('webhook_logs').insert({
                event: event.event || 'unknown',
                reference: event.data?.reference || null,
                payload: event
            });
        }

        // Process successful charge
        if (event.event === 'charge.success') {
            const data = event.data;
            const reference = data.reference;
            const mpesaReceipt =
                data.metadata?.mpesa_receipt ||
                data.receipt_number ||
                data.authorization?.receipt_number ||
                data.id?.toString() ||
                reference;

            if (supabase) {
                const { error: updateError } = await supabase
                    .from('payments')
                    .update({
                        status: 'completed',
                        channel: data.channel || 'mobile_money',
                        mpesa_receipt: mpesaReceipt,
                        paystack_id: data.id,
                        updated_at: new Date().toISOString()
                    })
                    .eq('reference', reference);

                if (updateError) {
                    console.error('Failed to update payment status in Supabase:', updateError.message);
                } else {
                    console.log(`✅ Payment Ref ${reference} marked COMPLETED in Supabase!`);
                }
            }
        }

        // Acknowledge receipt to Paystack
        return res.status(200).send('OK');

    } catch (err) {
        console.error('Webhook Error:', err);
        return res.status(500).send('Server error');
    }
};

app.post('/api/paystack/webhook', handlePaystackWebhook);
app.post('/api/mpesa/callback', handlePaystackWebhook);

// 3. Payment Status Polling / Fallback Verification
// Handles /api/mpesa/status and /api/payment/status
const handleStatusCheck = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

    try {
        const reference = req.query.reference || req.query.checkoutRequestId;
        const sessionId = req.query.sessionId;

        if (!reference && !sessionId) {
            return res.status(400).json({ success: false, message: 'Reference or sessionId required.' });
        }

        if (!supabase) {
            return res.status(500).json({ success: false, message: 'Supabase database not initialized.' });
        }

        // Query Supabase
        let query = supabase.from('payments').select('*').limit(1);
        if (reference) {
            query = query.eq('reference', reference);
        } else if (sessionId) {
            query = query.eq('session_id', sessionId);
        }

        const { data, error } = await query;

        if (error || !data || data.length === 0) {
            return res.status(404).json({ success: false, message: 'Payment record not found.' });
        }

        let payment = data[0];

        // If still pending, directly verify with Paystack in case webhook was delayed
        if (payment.status === 'pending' && paystackSecretKey && payment.reference) {
            try {
                const verifyRes = await axios.get(
                    `https://api.paystack.co/transaction/verify/${payment.reference}`,
                    { headers: { Authorization: `Bearer ${paystackSecretKey}` } }
                );

                if (verifyRes.data?.data?.status === 'success') {
                    const vData = verifyRes.data.data;
                    const receipt =
                        vData.metadata?.mpesa_receipt ||
                        vData.receipt_number ||
                        vData.authorization?.receipt_number ||
                        vData.reference;

                    // Update database
                    const { data: updatedRows } = await supabase
                        .from('payments')
                        .update({
                            status: 'completed',
                            channel: vData.channel || 'mobile_money',
                            mpesa_receipt: receipt,
                            paystack_id: vData.id || payment.paystack_id,
                            updated_at: new Date().toISOString()
                        })
                        .eq('reference', payment.reference)
                        .select('*');

                    if (updatedRows && updatedRows[0]) {
                        payment = updatedRows[0];
                    } else {
                        payment.status = 'completed';
                        payment.mpesa_receipt = receipt;
                    }
                }
            } catch (vErr) {
                // Ignore verify failure and return current status
            }
        }

        // OPTION A: Lock the payment on first completed auto-unlock so Student B cannot reuse the code manually
        if (payment.status === 'completed') {
            if (payment.metadata?.claimed) {
                // Allow only the original paying/claiming session to re-read status (network retry tolerance)
                const ownerSession = payment.metadata.claimed_session || payment.session_id;
                const isOwnerSession = Boolean(sessionId && ownerSession && sessionId === ownerSession);
                if (!isOwnerSession) {
                    return res.status(403).json({
                        success: false,
                        alreadyUsed: true,
                        message: 'This payment has already been used to unlock results. Each calculation requires its own payment.',
                        data: { status: 'claimed' }
                    });
                }
            } else {
                const claimRes = await atomicClaimPayment(payment, 'auto_unlock', sessionId || payment.session_id);
                if (claimRes.claimed && claimRes.payment) {
                    payment = claimRes.payment;
                } else if (claimRes.alreadyClaimed) {
                    const isOwnerSession = Boolean(sessionId && sessionId === payment.session_id);
                    if (!isOwnerSession) {
                        return res.status(403).json({
                            success: false,
                            alreadyUsed: true,
                            message: 'This payment has already been used to unlock results. Each calculation requires its own payment.',
                            data: { status: 'claimed' }
                        });
                    }
                } else if (claimRes.error) {
                    console.error('Failed to claim payment during status check:', claimRes.error.message);
                }
            }
        }

        return res.json({
            success: true,
            data: {
                status: payment.status,
                reference: payment.reference,
                sessionId: payment.session_id,
                amount: payment.amount,
                category: payment.category,
                mpesaCode: payment.mpesa_receipt || payment.reference,
                claimed: Boolean(payment.metadata?.claimed)
            }
        });

    } catch (err) {
        console.error('Status Check Error:', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

app.get('/api/mpesa/status', handleStatusCheck);
app.get('/api/payment/status', handleStatusCheck);

// 4. Access Verification
app.post('/api/payment/has-access', async (req, res) => {
    try {
        const { sessionId, reference } = req.body;
        if (!sessionId && !reference) return res.json({ success: true, hasAccess: false });

        if (!supabase) return res.status(500).json({ success: false, message: 'Database not initialized.' });

        let query = supabase.from('payments').select('id, status, metadata').eq('status', 'completed').limit(1);
        if (reference) {
            query = query.eq('reference', reference);
        } else {
            query = query.eq('session_id', sessionId);
        }

        const { data } = await query;
        const hasAccess = data && data.length > 0;

        return res.json({
            success: true,
            hasAccess,
            claimed: hasAccess ? Boolean(data[0].metadata?.claimed) : false
        });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// 5. Verify M-Pesa Code Manually (Option A: Grade-Locked Re-View with 7-Day Expiry)
app.post('/api/mpesa/verify-mpesa-code', async (req, res) => {
    try {
        const { mpesaCode, category, sessionId, grades } = req.body || {};
        if (!mpesaCode || typeof mpesaCode !== 'string') {
            return res.status(400).json({ success: false, message: 'M-Pesa code is required.' });
        }
        if (!supabase) return res.status(500).json({ success: false, message: 'Database not initialized.' });

        const trimmed = mpesaCode.trim().toUpperCase();

        // Sanitize input to prevent PostgREST .or() filter injection
        if (!SAFE_CODE_REGEX.test(trimmed)) {
            return res.status(400).json({
                success: false,
                invalidFormat: true,
                message: 'Invalid M-Pesa code format. Please enter only letters and numbers (e.g. SLG49817XZ).'
            });
        }

        const { data, error } = await supabase
            .from('payments')
            .select('*')
            .or(`mpesa_receipt.eq.${trimmed},reference.eq.${trimmed}`)
            .eq('status', 'completed')
            .limit(1);

        if (error || !data || data.length === 0) {
            return res.status(404).json({
                success: false,
                message: 'Transaction code not found or payment not yet confirmed by Safaricom/Paystack.'
            });
        }

        const payment = data[0];
        const reqGradesHash = computeGradesHash(grades);

        // Enforce package tier (prevents using a cheaper package code to unlock a higher package)
        if (category && !isCategoryAllowed(payment.category, category)) {
            return res.status(403).json({
                success: false,
                tierMismatch: true,
                message: `This payment is for the "${payment.category}" package (KES ${payment.amount}) and cannot unlock the "${category}" package.`
            });
        }

        // Already claimed: allow re-view ONLY for exact same grades within the 7-day window
        if (payment.metadata?.claimed) {
            const storedHash = payment.metadata.grades_hash || null;
            if (storedHash && reqGradesHash && safeEqualHex(storedHash, reqGradesHash)) {
                const expiryMs = getReViewExpiryMs(payment.metadata);
                if (expiryMs && Date.now() <= expiryMs) {
                    return res.json({
                        success: true,
                        hasAccess: true,
                        reView: true,
                        expiresAt: new Date(expiryMs).toISOString(),
                        data: {
                            ...payment,
                            sessionId: payment.session_id,
                            mpesaCode: payment.mpesa_receipt || payment.reference
                        }
                    });
                }
                return res.status(403).json({
                    success: false,
                    expired: true,
                    alreadyUsed: true,
                    message: `The ${RE_VIEW_WINDOW_DAYS}-day re-view window for this M-Pesa code has expired. Please make a new payment to generate a fresh report.`
                });
            }

            return res.status(400).json({
                success: false,
                alreadyUsed: true,
                usedAt: payment.metadata.claimed_at || null,
                message: storedHash
                    ? 'This M-Pesa code is locked to a different set of KCSE grades. Each student report requires its own payment.'
                    : 'This M-Pesa code has already been used to unlock results. Each calculation requires its own payment.'
            });
        }

        // ATOMIC conditional claim (prevents race condition when two users submit the same code simultaneously)
        const claimRes = await atomicClaimPayment(
            payment,
            'manual_code',
            sessionId || payment.session_id,
            reqGradesHash
        );

        if (claimRes.error) {
            console.error('Supabase claim update failed:', claimRes.error.message);
            return res.status(500).json({
                success: false,
                message: 'Could not finalize payment claim. Please try again shortly.'
            });
        }

        if (!claimRes.claimed) {
            return res.status(400).json({
                success: false,
                alreadyUsed: true,
                message: 'This M-Pesa code has already been used to unlock results. Each calculation requires its own payment.'
            });
        }

        const claimedPayment = claimRes.payment;
        return res.json({
            success: true,
            hasAccess: true,
            reView: false,
            expiresAt: claimedPayment.metadata?.re_view_expires_at || null,
            data: {
                ...claimedPayment,
                sessionId: claimedPayment.session_id,
                mpesaCode: claimedPayment.mpesa_receipt || claimedPayment.reference
            }
        });
    } catch (e) {
        return res.status(500).json({ success: false, message: e.message });
    }
});

// 6. Health Check & Ping
app.get('/', (req, res) => {
    res.send(`Course Corner Backend API is running (${VERSION}).`);
});

app.get('/api/ping', async (req, res) => {
    const keyLoaded = !!(process.env.PAYSTACK_SECRET_KEY);
    const keyPrefix = process.env.PAYSTACK_SECRET_KEY ? process.env.PAYSTACK_SECRET_KEY.substring(0, 12) + '...' : 'NOT SET';
    const isDemo = !process.env.PAYSTACK_SECRET_KEY ||
        process.env.PAYSTACK_SECRET_KEY === 'demo' ||
        process.env.PAYSTACK_SECRET_KEY.includes('your_key_here') ||
        process.env.PAYSTACK_SECRET_KEY.includes('paste_your');

    const supabaseConfigured = !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
    let supabaseReachable = false;
    let supabaseError = null;

    if (supabase) {
        try {
            const { error } = await supabase.from('payments').select('id').limit(1);
            if (error) {
                supabaseError = error.message;
            } else {
                supabaseReachable = true;
            }
        } catch (err) {
            supabaseError = err.message;
        }
    }

    res.json({
        ok: true,
        version: VERSION,
        timestamp: Date.now(),
        reViewWindowDays: RE_VIEW_WINDOW_DAYS,
        paystack: { keyLoaded, keyPrefix, isDemo },
        supabase: {
            configured: supabaseConfigured,
            reachable: supabaseReachable,
            ...(supabaseError ? { error: supabaseError } : {})
        }
    });
});

// Start Server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Course Corner API (${VERSION}) listening on port ${PORT}`);
});
