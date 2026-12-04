/* eslint-disable no-console */
/**
 * A book's own "Free delivery" offer (4 Dec 2026) — isolated in-memory MongoDB,
 * real Express app via supertest; never the live DB.
 *
 *   off                 delivery charged as before
 *   on, everyone        delivery (COD extra included) waived, price untouched
 *   on, online only     waived for an online order, charged on cash on delivery
 *   mixed parcel        a free book does not carry a paid one along: charged
 *   admin               the offer saves through PATCH /books/:id and comes back
 *                       on the public book
 *
 * Run:  npx ts-node src/__tests__/free-delivery-offer.e2e.ts
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { approveDevice } from './_approveDevice';

let passed = 0;
let failed = 0;
function check(cond: boolean, msg: string, extra?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${msg}`);
  } else {
    failed++;
    console.log(`  ❌ ${msg}${extra === undefined ? '' : ` — ${JSON.stringify(extra)}`}`);
  }
}

async function main() {
  const mongod = await MongoMemoryServer.create();
  process.env.DATABASE_URL = mongod.getUri();
  process.env.JWT_ACCESS_SECRET = 'test_access_secret';
  process.env.JWT_REFRESH_SECRET = 'test_refresh_secret';
  process.env.ORDER_CREATE_LIMIT = '1000';

  const { default: app } = await import('../app');
  const { dbConnect } = await import('../app/utils/dbConnect');
  await dbConnect();

  const { Book } = await import('../app/modules/book/book.model');
  const { User } = await import('../app/modules/user/user.model');
  const { MedicalCollege } = await import('../app/modules/medicalCollege/medicalCollege.model');
  const { Settings } = await import('../app/modules/settings/settings.model');
  const api = () => request(app);

  // ৳120 a parcel, ৳20 more on cash on delivery.
  await Settings.create({ deliveryCharge: 120, codExtraCharge: 20, freeDeliveryAbove: 0 } as any);
  const dmc: any = await MedicalCollege.create({
    name: 'Dhaka Medical College', searchKey: 'dhaka medical college', type: 'government',
    division: 'ঢাকা', district: 'ঢাকা', upazila: 'শাহবাগ', deliveryCharge: null,
  });

  const mk = (slug: string, offers?: any) =>
    Book.create({
      id: Math.floor(Math.random() * 1e6), title: slug, slug, price: 500,
      format: 'printed', stock: 500, ...(offers ? { offers } : {}),
    });
  await mk('plain');
  await mk('free-all', { freeDelivery: { enabled: true, label: 'ফ্রি ডেলিভারি', onlineOnly: false } });
  await mk('free-online', { freeDelivery: { enabled: true, label: '', onlineOnly: true } });
  await mk('free-off', { freeDelivery: { enabled: false, label: 'x', onlineOnly: false } });
  // A real discount beside free delivery: the price cut must still apply.
  await mk('free-and-discount', {
    normal: { enabled: true, label: 'ছাড়', type: 'fixed', amount: 50 },
    freeDelivery: { enabled: true },
  });

  let n = 0;
  const order = async (lines: [string, number][], cod: boolean) => {
    n += 1;
    const r = await api()
      .post('/api/orders')
      .send({
        items: lines.map(([s, q]) => ({ bookSlugOrId: s, quantity: q })),
        shippingAddress: {
          name: 'B', phone: `0171${String(1000000 + n).slice(-7)}`, address: 'Rd 5',
          city: 'শাহবাগ', division: 'ঢাকা', district: 'ঢাকা', upazila: 'শাহবাগ',
        },
        ...(cod ? { paymentMethod: 'cod' } : {}),
        medicalCollege: String(dmc._id),
      });
    const d = r.body?.data || {};
    return { status: r.status, msg: r.body?.message, charge: d.deliveryCharge, waived: d.deliveryWaived, total: d.total, discount: d.discount };
  };

  console.log('\n── No free-delivery offer ──');
  {
    const a = await order([['plain', 1]], true);
    check(a.status === 201 && a.charge === 140 && a.waived === 0 && a.total === 640, `plain book, COD → ৳140 delivery, total ৳640 (got ${a.charge}/${a.total})`, a);
    const b = await order([['free-off', 1]], true);
    check(b.charge === 140 && b.waived === 0, `offer switched off → still ৳140 (got ${b.charge})`, b);
  }

  console.log('\n── Free delivery for everyone ──');
  {
    const a = await order([['free-all', 1]], true);
    check(a.status === 201 && a.charge === 0 && a.waived === 140 && a.total === 500, `COD → delivery ৳0, ৳140 waived, total ৳500 (got ${a.charge}/${a.waived}/${a.total})`, a);
    const b = await order([['free-all', 3]], false);
    check(b.charge === 0 && b.total === 1500, `online, 3 copies → delivery ৳0, total ৳1500 (got ${b.charge}/${b.total})`, b);
    const c = await order([['free-and-discount', 1]], true);
    check(c.charge === 0 && c.discount === 50 && c.total === 450, `with a ৳50 discount too → ৳450, both apply (got ${c.charge}/${c.discount}/${c.total})`, c);
  }

  console.log('\n── Free delivery only when paying online ──');
  {
    const cod = await order([['free-online', 1]], true);
    check(cod.charge === 140 && cod.waived === 0 && cod.total === 640, `COD → charged ৳140 (got ${cod.charge})`, cod);
    const online = await order([['free-online', 1]], false);
    check(online.charge === 0 && online.waived === 120 && online.total === 500, `online → ৳0, ৳120 waived (got ${online.charge}/${online.waived})`, online);
  }

  console.log('\n── A parcel with a free book and a paid one ──');
  {
    const m = await order([['free-all', 1], ['plain', 1]], true);
    check(m.status === 201 && m.charge > 0 && m.waived === 0, `free + plain in one parcel → delivery charged (got ${m.charge})`, m);
    const both = await order([['free-all', 1], ['free-and-discount', 1]], true);
    check(both.charge === 0, `two free books → free (got ${both.charge})`, both);
  }

  console.log('\n── Admin saves the offer ──');
  {
    const email = 'owner@t.com';
    await api().post('/api/auth/register').send({ firstName: 'O', lastName: 'T', email, password: 'pass1234', whatsappNumber: '01712345678' });
    await User.updateOne({ email }, { role: 'superAdmin', status: 'active' });
    await approveDevice(email, 'd-owner');
    const login = await api().post('/api/auth/login').set('x-device-id', 'd-owner').send({ email, password: 'pass1234' });
    const auth = { Authorization: `Bearer ${login.body?.data?.accessToken}` };
    const plain: any = await Book.findOne({ slug: 'plain' }).lean();
    const id = String(plain._id);
    const r = await api()
      .patch(`/api/books/${id}`)
      .set(auth)
      .set('x-device-id', 'd-owner')
      .send({ offers: { freeDelivery: { enabled: true, label: 'ঈদ ফ্রি ডেলিভারি', onlineOnly: true } } });
    check(r.status === 200, `PATCH /books/:id with offers.freeDelivery → 200 (got ${r.status})`, r.body?.message);
    const pub = await api().get('/api/books/plain');
    const fd = pub.body?.data?.offers?.freeDelivery;
    check(!!fd?.enabled && fd?.label === 'ঈদ ফ্রি ডেলিভারি' && fd?.onlineOnly === true, 'the public book carries it back', fd);
    const online = await order([['plain', 1]], false);
    check(online.charge === 0, `and an online order of it now ships free (got ${online.charge})`, online);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await (await import('mongoose')).default.disconnect();
  await mongod.stop();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
