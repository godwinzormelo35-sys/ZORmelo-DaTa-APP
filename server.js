require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

// 1. Seller Register or Login (Phone + 4-Digit PIN)
app.post('/api/auth', async (req, res) => {
  const { phone_number, pin, full_name, mode } = req.body;
  if (!phone_number || !pin) return res.status(400).json({ error: 'Phone number and PIN required' });

  const pinHash = hashPin(pin);

  if (mode === 'register') {
    if (!full_name) return res.status(400).json({ error: 'Full name required to register' });
    const { data, error } = await supabase
      .from('zd_sellers')
      .insert({ full_name, phone_number, pin_hash: pinHash, wallet_balance: 0.00 })
      .select('id, full_name, phone_number, tier, wallet_balance')
      .single();

    if (error) return res.status(400).json({ error: 'Phone number already registered or invalid' });
    return res.json({ seller: data });
  }

  const { data: seller, error } = await supabase
    .from('zd_sellers')
    .select('id, full_name, phone_number, tier, wallet_balance, pin_hash')
    .eq('phone_number', phone_number)
    .single();

  if (error || !seller || seller.pin_hash !== pinHash) {
    return res.status(401).json({ error: 'Invalid phone number or PIN' });
  }

  delete seller.pin_hash;
  res.json({ seller });
});

// 2. Fetch Seller Profile, Bundles & Recent Orders
app.get('/api/bootstrap/:sellerId', async (req, res) => {
  const { sellerId } = req.params;
  const [{ data: seller }, { data: bundles }, { data: orders }] = await Promise.all([
    supabase.from('zd_sellers').select('id, full_name, phone_number, tier, wallet_balance').eq('id', sellerId).single(),
    supabase.from('zd_bundles').select('*').eq('is_active', true).order('data_size_mb'),
    supabase.from('zd_orders').select('*, zd_bundles(network, label)').eq('seller_id', sellerId).order('created_at', { ascending: false }).limit(25)
  ]);
  res.json({ seller, bundles, orders });
});

// 3. Initialize Paystack MoMo Top-Up
app.post('/api/topup/init', async (req, res) => {
  const { seller_id, amount_ghs, email } = req.body;
  if (!seller_id || Number(amount_ghs) < 50) {
    return res.status(400).json({ error: 'Minimum wallet deposit is GH₵ 50.00' });
  }

  try {
    const paystackRes = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email: email || 'seller@mopmelo.com',
        amount: Math.round(Number(amount_ghs) * 100),
        currency: 'GHS',
        channels: ['mobile_money', 'card'],
        metadata: { seller_id }
      })
    });
    const data = await paystackRes.json();
    if (!data.status) return res.status(400).json({ error: data.message });
    res.json({ authorization_url: data.data.authorization_url, reference: data.data.reference });
  } catch (err) {
    res.status(500).json({ error: 'Unable to initialize MoMo payment' });
  }
});

// 4. Sync Offline / Live Order & Dispatch to Wholesale Vendor API
app.post('/api/orders/sync', async (req, res) => {
  const { client_order_id, seller_id, bundle_id, recipient_phone } = req.body;

  const { data: result, error } = await supabase.rpc('zd_place_data_order', {
    p_client_order_id: client_order_id,
    p_seller_id: seller_id,
    p_bundle_id: bundle_id,
    p_recipient_phone: recipient_phone
  });

  if (error) return res.status(400).json({ error: error.message });
  if (result.status === 'duplicate_ignored') return res.json(result);

  try {
    const { data: bundle } = await supabase.from('zd_bundles').select('*').eq('id', bundle_id).single();

    const vendorRes = await fetch(process.env.VENDOR_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.VENDOR_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        network: bundle.network,
        volume_mb: bundle.data_size_mb,
        recipient: recipient_phone,
        reference: result.order_id
      })
    });

    const vendorData = await vendorRes.json();
    if (!vendorRes.ok) throw new Error(vendorData.message || 'Vendor dispatch failed');

    await supabase.from('zd_orders')
      .update({ status: 'delivered', vendor_ref: vendorData.reference || 'OK' })
      .eq('id', result.order_id);

    res.json({ status: 'delivered', order_id: result.order_id, new_balance: result.new_balance });
  } catch (err) {
    const { data: order } = await supabase.from('zd_orders').select('*').eq('id', result.order_id).single();
    if (order && order.status === 'processing') {
      const { data: seller } = await supabase.from('zd_sellers').select('wallet_balance').eq('id', order.seller_id).single();
      const refundedBalance = Number(seller.wallet_balance) + Number(order.amount_charged);

      await supabase.from('zd_sellers').update({ wallet_balance: refundedBalance }).eq('id', order.seller_id);
      await supabase.from('zd_orders').update({ status: 'failed_refunded' }).eq('id', order.id);
      await supabase.from('zd_wallet_transactions').insert({
        seller_id: order.seller_id,
        type: 'auto_refund',
        amount: order.amount_charged,
        balance_after: refundedBalance,
        reference: `refund_${order.id}`
      });
    }
    res.status(502).json({ error: 'Network delivery failed; wallet automatically refunded.' });
  }
});

// 5. Paystack MoMo Top-Up Webhook
app.post('/api/webhooks/paystack', async (req, res) => {
  const hash = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY)
    .update(JSON.stringify(req.body)).digest('hex');

  if (hash !== req.headers['x-paystack-signature']) return res.sendStatus(401);

  const event = req.body;
  if (event.event === 'charge.success') {
    const amountGHS = event.data.amount / 100;
    const sellerId = event.data.metadata.seller_id;
    const reference = event.data.reference;

    const { data: existing } = await supabase.from('zd_wallet_transactions').select('id').eq('reference', reference).single();
    if (!existing) {
      const { data: seller } = await supabase.from('zd_sellers').select('wallet_balance').eq('id', sellerId).single();
      const newBalance = Number(seller.wallet_balance) + amountGHS;

      await supabase.from('zd_sellers').update({ wallet_balance: newBalance }).eq('id', sellerId);
      await supabase.from('zd_wallet_transactions').insert({
        seller_id: sellerId,
        type: 'deposit',
        amount: amountGHS,
        balance_after: newBalance,
        reference
      });
    }
  }
  res.sendStatus(200);
});

// 6. Admin Endpoints (Protected by ADMIN_PASSWORD)
function checkAdmin(req, res, next) {
  if (!process.env.ADMIN_PASSWORD || req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

app.get('/api/admin/overview', checkAdmin, async (req, res) => {
  const [{ data: sellers }, { data: orders }] = await Promise.all([
    supabase.from('zd_sellers').select('id, full_name, phone_number, tier, wallet_balance, created_at').order('created_at', { ascending: false }),
    supabase.from('zd_orders').select('*, zd_sellers(full_name), zd_bundles(network, label)').order('created_at', { ascending: false }).limit(50)
  ]);
  res.json({ sellers, orders });
});

app.post('/api/admin/credit', checkAdmin, async (req, res) => {
  const { phone_number, amount_ghs, note } = req.body;
  const { data: seller, error } = await supabase.from('zd_sellers').select('*').eq('phone_number', phone_number).single();
  if (error || !seller) return res.status(404).json({ error: 'Seller phone not found' });

  const newBalance = Number(seller.wallet_balance) + Number(amount_ghs);
  await supabase.from('zd_sellers').update({ wallet_balance: newBalance }).eq('id', seller.id);
  await supabase.from('zd_wallet_transactions').insert({
    seller_id: seller.id,
    type: 'deposit',
    amount: Number(amount_ghs),
    balance_after: newBalance,
    reference: `admin_${Date.now()}_${note || 'bank'}`
  });

  res.json({ success: true, new_balance: newBalance });
});

app.listen(process.env.PORT || 3000, () => console.log('Zormelo Data v2 Server running'));
