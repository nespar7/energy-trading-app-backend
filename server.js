import "dotenv/config";
import express from "express";
import cors from "cors";
import admin from "firebase-admin";

const app = express();
app.use(express.json());
app.use(cors({ origin: true }));

// Admin SDK: uses service account via GOOGLE_APPLICATION_CREDENTIALS
admin.initializeApp({
	credential: admin.credential.applicationDefault(),
	projectId: process.env.FIRESTORE_PROJECT_ID,
});
const db = admin.firestore();

/* ---------- helpers ---------- */
async function queueNotificationTx(tx, uid, type, payload) {
	const ref = db.collection("users").doc(uid).collection("notifications").doc();
	tx.set(ref, {
		type,
		payload,
		read: false,
		ts: admin.firestore.FieldValue.serverTimestamp(),
	});
}

function newId(colPath) {
	return db.collection(colPath).doc().id;
}

function nowTs() {
	return admin.firestore.FieldValue.serverTimestamp();
}

const roundDownToQuarterUTC = (d) => {
	const m = d.getUTCMinutes();
	const q = Math.floor(m / 15) * 15;
	return new Date(
		Date.UTC(
			d.getUTCFullYear(),
			d.getUTCMonth(),
			d.getUTCDate(),
			d.getUTCHours(),
			q,
			0,
			0
		)
	);
};
const bucketIdFromUtc = (ts) => {
	const y = ts.getUTCFullYear().toString().padStart(4, "0");
	const mo = (ts.getUTCMonth() + 1).toString().padStart(2, "0");
	const d = ts.getUTCDate().toString().padStart(2, "0");
	const h = ts.getUTCHours().toString().padStart(2, "0");
	const mi = ts.getUTCMinutes().toString().padStart(2, "0");
	return `${y}${mo}${d}${h}${mi}`;
};
const fix3 = (v) => Number(v.toFixed(3));
const syntheticBaseAt = (tsUtc) => {
	const minutesOffset = 330; // shape to IST day profile
	const local = new Date(tsUtc.getTime() + minutesOffset * 60_000);
	const hour = local.getHours() + local.getMinutes() / 60;
	const sin = Math.sin((2 * Math.PI * hour) / 24 - Math.PI / 3);
	const baseline = 0.7 + 0.5 * sin;
	const noise = (Math.random() * 2 - 1) * 0.08;
	const consumption = Math.max(0.2, Math.min(1.2, baseline + noise));
	let solar = 0;
	if (hour >= 7 && hour <= 18) {
		const x = (hour - 12) / 5;
		solar = Math.max(0, 0.6 * (1 - x * x)) + (Math.random() * 2 - 1) * 0.05;
	}
	return {
		consumptionKwh: fix3(consumption),
		productionKwh: fix3(Math.max(0, solar)),
	};
};

/* ---------- auth middleware ---------- */
async function getUidFromAuthHeader(req) {
	const auth = req.headers.authorization || "";
	const m = auth.match(/^Bearer (.+)$/i);
	if (!m) return null;
	try {
		const decoded = await admin.auth().verifyIdToken(m[1]);
		return decoded.uid;
	} catch {
		return null;
	}
}

/* ---------- core write (transaction) ---------- */
async function upsertBucketTx(uid, bucketStartUtc) {
	const userRef = db.collection("users").doc(uid);
	const barRef = userRef
		.collection("energyBars")
		.doc(bucketIdFromUtc(bucketStartUtc));
	const batteryRef = userRef.collection("battery").doc("main");

	return await db.runTransaction(async (tx) => {
		// ---- 1) READS FIRST (no writes above this line) ----
		const [userSnap, batSnap] = await Promise.all([
			tx.get(userRef),
			tx.get(batteryRef),
		]);

		// Prepare values from reads (no Firestore writes yet)
		let shouldCreateUser = false;
		if (!userSnap.exists) {
			shouldCreateUser = true;
		}

		// Battery defaults
		let cap = 10.0,
			cRate = 0.5,
			eff = 0.9,
			soc = 5.0,
			reserveSell = 0.0;
		let needInitBattery = false;
		if (!batSnap.exists) {
			needInitBattery = true;
		} else {
			const bm = batSnap.data();
			cap = Number(bm.capacityKwh ?? cap);
			cRate = Number(bm.maxCRate ?? cRate);
			eff = Number(bm.roundTripEff ?? eff);
			soc = Number(bm.socKwh ?? soc);
			reserveSell = Number(bm.reserveSellKwh ?? 0);
			if (soc > cap) soc = cap;
			if (reserveSell < 0) reserveSell = 0;
		}

		// ---- 2) DO YOUR MATH IN MEMORY ----
		// ---- base energy & battery math (biased prod) ----
		const base = syntheticBaseAt(bucketStartUtc);
		const dtH = 0.25; // 15m
		const pMax = cap * cRate;
		const eMax = pMax * dtH;
		const etaC = Math.sqrt(eff),
			etaD = Math.sqrt(eff);

		let charge = 0,
			discharge = 0,
			gImport = 0,
			gExport = 0;

		// Start with synthetic values
		let consumption = base.consumptionKwh;
		let production = Math.max(base.productionKwh, consumption * 1.1); // +10% bias

		production = Math.min(production, 1.8); // cap per 15m bucket (demo)

		// If battery is already full, enforce no-export
		const headroom = Math.max(0, cap - soc);
		if (headroom <= 1e-6) {
			production = consumption; // no export at cap
		}

		// Discharge mode: if SoC > 50% and 1-in-3 chance, make consumption slightly higher
		const socRatio = cap > 0 ? soc / cap : 0;
		if (socRatio > 0.5 && Math.random() < 1.0 / 3.0) {
			consumption = Math.max(consumption, production * 1.05); // 5% above prod
		}

		const net = production - consumption;

		if (net > 0) {
			const canStore = Math.min(net, Math.min(eMax, headroom));
			charge = canStore;
			soc = Math.min(cap, soc + canStore * etaC);

			if (soc >= cap - 1e-6 && net - canStore > 0) {
				gExport = 0;
				production = consumption + canStore; // rewrite so export=0
			} else {
				gExport = net - canStore;
			}
		} else if (net < 0) {
			const need = -net;
			const canDischarge = Math.min(eMax, soc / etaD);
			discharge = Math.min(need, canDischarge);
			soc = Math.max(0, soc - discharge * etaD);
			gImport = need - discharge;
		}

		// use 'production' and 'consumption' below when writing the bar

		// ---- 3) WRITES (no more reads below this line) ----
		if (shouldCreateUser) {
			tx.set(
				userRef,
				{ createdAt: admin.firestore.FieldValue.serverTimestamp() },
				{ merge: true }
			);
		}
		if (needInitBattery) {
			tx.set(
				batteryRef,
				{
					capacityKwh: cap,
					maxCRate: cRate,
					roundTripEff: eff,
					socKwh: soc, // store the computed soc as initial too
					reserveSellKwh: reserveSell,
					updatedAt: admin.firestore.FieldValue.serverTimestamp(),
				},
				{ merge: true }
			);
		} else {
			tx.update(batteryRef, {
				socKwh: fix3(soc),
				updatedAt: admin.firestore.FieldValue.serverTimestamp(),
			});
		}

		tx.set(
			barRef,
			{
				ts: admin.firestore.Timestamp.fromDate(bucketStartUtc),
				consumptionKwh: fix3(consumption),
				productionKwh: fix3(production),
				batteryChargeKwh: fix3(charge),
				batteryDischargeKwh: fix3(discharge),
				gridImportKwh: fix3(gImport),
				gridExportKwh: fix3(gExport),
				socKwh: fix3(soc),
			},
			{ merge: true }
		);

		return { bucketId: bucketIdFromUtc(bucketStartUtc), socKwh: fix3(soc) };
	});
}

async function queueWalletTxnTx(tx, uid, type, amount, meta) {
	const ref = db.collection("users").doc(uid).collection("walletTxns").doc();
	tx.set(ref, {
		type, // 'buy' | 'sell'
		amount: Number(amount.toFixed(2)), // +credit / -debit
		...meta, // { price, qtyKwh, tradeId, orderId }
		ts: admin.firestore.FieldValue.serverTimestamp(),
	});
}

/* ---------- routes ---------- */
app.get("/healthz", (_req, res) => {
	console.log("Healthz called");
	return res.json({ ok: true });
});

// POST /upsertBucket { tsMillis? }
app.post("/upsertBucket", async (req, res) => {
	console.log("Upsert Bucket called");
	try {
		const uid = await getUidFromAuthHeader(req);
		if (!uid) return res.status(401).json({ error: "unauthenticated" });
		const tsMillis =
			typeof req.body?.tsMillis === "number" ? req.body.tsMillis : Date.now();
		const start = roundDownToQuarterUTC(new Date(tsMillis));
		const r = await upsertBucketTx(uid, start);
		res.json({ ok: true, ...r });
	} catch (e) {
		console.error("upsertBucket error", e);
		res.status(500).json({ ok: false, error: String(e) });
	}
});

// POST /upsertRange { hours=3, endMillis? }
app.post("/upsertRange", async (req, res) => {
	console.log("Upsert Range called");
	try {
		const uid = await getUidFromAuthHeader(req);
		if (!uid) return res.status(401).json({ error: "unauthenticated" });
		const hours = Math.min(Math.max(Number(req.body?.hours ?? 3), 1), 24);
		const end = roundDownToQuarterUTC(
			new Date(
				typeof req.body?.endMillis === "number"
					? req.body.endMillis
					: Date.now()
			)
		);
		const start = new Date(end.getTime() - hours * 3600_000);
		let count = 0;
		for (let t = start.getTime(); t <= end.getTime(); t += 15 * 60_000) {
			await upsertBucketTx(uid, new Date(t));
			count++;
		}
		res.json({ ok: true, count });
	} catch (e) {
		console.error("upsertRange error", e);
		res.status(500).json({ ok: false, error: String(e) });
	}
});

// POST /market/placeOrder { side: 'buy'|'sell', qty, price }
app.post("/market/placeOrder", async (req, res) => {
	console.log("Place Order called");
	try {
		const me = await getUidFromAuthHeader(req);
		if (!me) return res.status(401).json({ error: "unauthenticated" });

		const side = String(req.body?.side || "").toLowerCase(); // 'buy' | 'sell'
		const qty = Number(req.body?.qty ?? 0);
		const price = Number(req.body?.price ?? 0);
		if (!["buy", "sell"].includes(side) || !(qty > 0) || !(price > 0)) {
			return res.status(400).json({ error: "invalid_input" });
		}

		const out = await db.runTransaction(async (tx) => {
			// ---- READS (all before writes) ----
			const meUserRef = db.collection("users").doc(me);
			const meWalletRef = meUserRef.collection("wallet").doc("main");
			const meBatteryRef = meUserRef.collection("battery").doc("main");

			const [meWallet, meBattery] = await Promise.all([
				tx.get(meWalletRef),
				tx.get(meBatteryRef),
			]);

			// my wallet/battery
			let bal = meWallet.exists ? Number(meWallet.data().balanceCoins || 0) : 0;
			let resv = meWallet.exists
				? Number(meWallet.data().reservedBuyCoins || 0)
				: 0;
			let cap = 10,
				soc = 0,
				reserveSell = 0,
				eff = 0.9;
			if (meBattery.exists) {
				const bm = meBattery.data();
				cap = Number(bm.capacityKwh ?? cap);
				soc = Number(bm.socKwh ?? soc);
				reserveSell = Number(bm.reserveSellKwh ?? reserveSell);
				eff = Number(bm.roundTripEff ?? eff);
			}
			const etaC = Math.sqrt(eff);

			// Opposite orders that cross
			let oppQ = db.collection("orders").where("status", "==", "open");
			if (side === "buy") {
				oppQ = oppQ
					.where("side", "==", "sell")
					.where("price", "<=", price)
					.orderBy("price", "asc")
					.limit(25);
			} else {
				oppQ = oppQ
					.where("side", "==", "buy")
					.where("price", ">=", price)
					.orderBy("price", "desc")
					.limit(25);
			}
			const oppSnap = await tx.get(oppQ);
			const oppOrders = oppSnap.docs
				.map((d) => ({ id: d.id, ...d.data() }))
				.filter((o) => o.uid !== me);

			// Validate + initial reserve/lock for my new order
			const initialLockCoins = side === "buy" ? qty * price : 0;
			if (side === "buy") {
				const available = bal - resv; // spendable that is not already reserved
				if (available + 1e-9 < initialLockCoins) {
					return {
						ok: false,
						error: "insufficient_funds",
						available,
						needed: initialLockCoins,
					};
				}
			} else {
				// sell
				const availableSell = Math.max(0, soc - reserveSell);
				if (availableSell + 1e-9 < qty) {
					return { ok: false, error: "insufficient_inventory", availableSell };
				}
			}

			// Pre-read counterparties' wallets/batteries so writes are valid in txn
			const uniqOppUids = [...new Set(oppOrders.map((o) => o.uid))];
			const oppWalletRefs = uniqOppUids.map((u) =>
				db.collection("users").doc(u).collection("wallet").doc("main")
			);
			const oppBatteryRefs = uniqOppUids.map((u) =>
				db.collection("users").doc(u).collection("battery").doc("main")
			);
			const oppWalletSnaps = await Promise.all(
				oppWalletRefs.map((r) => tx.get(r))
			);
			const oppBatterySnaps = await Promise.all(
				oppBatteryRefs.map((r) => tx.get(r))
			);
			const oppWalletMap = new Map(
				uniqOppUids.map((u, i) => [u, oppWalletSnaps[i]])
			);
			const oppBatteryMap = new Map(
				uniqOppUids.map((u, i) => [u, oppBatterySnaps[i]])
			);

			// ---- State vars (in-memory) ----
			const myOrderId = newId("orders");
			let myQtyOpen = qty;
			let mySpent = 0; // total coins spent (buy)
			let myReserveDelta = 0; // net change to reservedBuyCoins
			let myBalanceDelta = 0; // net change to balanceCoins
			let mySoc = soc; // buyer SoC updates if I am buyer
			let myReserveSell = reserveSell; // seller reserve if I am seller

			// Lock coins (buyer) OR hold energy (seller)
			if (side === "buy") {
				myBalanceDelta -= initialLockCoins; // move to reserved
				myReserveDelta += initialLockCoins;
			} else {
				myReserveSell += qty; // reserve energy for full order amount
			}

			// ---- MATCHING ----
			for (const o of oppOrders) {
				if (myQtyOpen <= 0) break;
				if (o.status !== "open" || o.qtyKwhOpen <= 0) continue;

				const priceCross = side === "buy" ? o.price <= price : o.price >= price;
				if (!priceCross) continue;

				const fillQty = Math.min(myQtyOpen, Number(o.qtyKwhOpen));
				const tradePrice = Number(o.price);
				const cost = fillQty * tradePrice;

				// Counterparty refs/snaps
				const cUid = o.uid;
				const cWalletRef = db
					.collection("users")
					.doc(cUid)
					.collection("wallet")
					.doc("main");
				const cBatteryRef = db
					.collection("users")
					.doc(cUid)
					.collection("battery")
					.doc("main");
				const cWalletSnap = oppWalletMap.get(cUid);
				const cBatterySnap = oppBatteryMap.get(cUid);

				let cBal = cWalletSnap?.exists
					? Number(cWalletSnap.data().balanceCoins || 0)
					: 0;
				let cResv = cWalletSnap?.exists
					? Number(cWalletSnap.data().reservedBuyCoins || 0)
					: 0;
				let cCap = 10,
					cSoc = 0,
					cResSell = 0,
					cEff = 0.9;
				if (cBatterySnap?.exists) {
					const bm = cBatterySnap.data();
					cCap = Number(bm.capacityKwh ?? cCap);
					cSoc = Number(bm.socKwh ?? cSoc);
					cResSell = Number(bm.reserveSellKwh ?? 0);
					cEff = Number(bm.roundTripEff ?? cEff);
				}
				const cEtaC = Math.sqrt(cEff);

				if (side === "buy") {
					// Me = buyer; Counterparty = seller
					// My reserves pay the cost (reduce reserved)
					myReserveDelta -= cost;
					mySpent += cost;
					// My SoC increases
					mySoc = Math.min(cap, mySoc + fillQty); // pure transfer; ignore efficiency
					// Seller gets credited; seller reserved energy goes down
					cBal += cost;
					cResSell = Math.max(0, cResSell - fillQty);

					tx.set(
						cWalletRef,
						{ balanceCoins: Number(cBal.toFixed(2)) },
						{ merge: true }
					);
					tx.set(
						cBatteryRef,
						{ reserveSellKwh: Number(cResSell.toFixed(3)) },
						{ merge: true }
					);
					// Seller wallet txn
					queueWalletTxnTx(tx, cUid, "sell", +cost, {
						price: tradePrice,
						qtyKwh: fillQty,
						orderId: o.id,
					});
				} else {
					// Me = seller; Counterparty = buyer
					// Buyer had coins reserved → reduce their reserved; increase buyer SoC
					cResv = Math.max(0, cResv - cost);
					cSoc = Math.min(cCap, cSoc + fillQty);
					// I (seller) get credited; my reserved energy decreases
					myBalanceDelta += cost;
					myReserveSell = Math.max(0, myReserveSell - fillQty);

					tx.set(
						cWalletRef,
						{ reservedBuyCoins: Number(cResv.toFixed(2)) },
						{ merge: true }
					);
					tx.set(
						cBatteryRef,
						{ socKwh: Number(cSoc.toFixed(3)) },
						{ merge: true }
					);
					// Buyer wallet txn (debit, from reserve)
					queueWalletTxnTx(tx, cUid, "buy", -cost, {
						price: tradePrice,
						qtyKwh: fillQty,
						orderId: o.id,
					});
				}

				// Update resting order qty/status
				const oppNewQty = Number(o.qtyKwhOpen) - fillQty;
				const oppRef = db.collection("orders").doc(o.id);
				tx.update(oppRef, {
					qtyKwhOpen: Number(Math.max(0, oppNewQty).toFixed(3)),
					status: oppNewQty <= 1e-9 ? "filled" : "open",
				});

				// Write trade doc + notifications
				const tradeId = newId("trades");
				tx.set(db.collection("trades").doc(tradeId), {
					buyOrderId: side === "buy" ? myOrderId : o.id,
					sellOrderId: side === "sell" ? myOrderId : o.id,
					buyerUid: side === "buy" ? me : cUid,
					sellerUid: side === "sell" ? me : cUid,
					qtyKwh: Number(fillQty.toFixed(3)),
					price: Number(tradePrice.toFixed(2)),
					ts: nowTs(),
				});

				// Notifs
				queueNotificationTx(tx, side === "buy" ? me : cUid, "order_fill", {
					role: "buyer",
					qty: fillQty,
					price: tradePrice,
				});
				queueNotificationTx(tx, side === "sell" ? me : cUid, "order_fill", {
					role: "seller",
					qty: fillQty,
					price: tradePrice,
				});

				myQtyOpen -= fillQty;
			}

			// ---- Finalize my own balances/reserves and order write ----
			// Apply my wallet changes
			let finalBal = bal + myBalanceDelta;
			let finalRes = resv + myReserveDelta;

			if (side === "buy") {
				// Keep a lock for remaining open qty (at my limit price), release the rest
				const neededLock = myQtyOpen * price; // coins to keep reserved for remainder
				const lockDelta = neededLock - (initialLockCoins - mySpent); // + means add more; - means release
				finalRes += lockDelta;
				finalBal -= lockDelta; // move between available<->reserved

				// Log buyer trade spend (aggregate) — optional per-trade logs already written for counterparty buyers in sell path
				if (mySpent > 0) {
					queueWalletTxnTx(tx, me, "buy", -mySpent, {
						price,
						qtyKwh: qty - myQtyOpen,
						orderId: myOrderId,
					});
				}
			} else {
				// Seller: update my reserved energy in battery
				tx.set(
					meBatteryRef,
					{ reserveSellKwh: Number(myReserveSell.toFixed(3)) },
					{ merge: true }
				);
				if (myBalanceDelta > 0) {
					queueWalletTxnTx(tx, me, "sell", +myBalanceDelta, {
						price,
						qtyKwh: qty - myQtyOpen,
						orderId: myOrderId,
					});
				}
			}

			tx.set(
				meWalletRef,
				{
					balanceCoins: Number(finalBal.toFixed(2)),
					reservedBuyCoins: Number(finalRes.toFixed(2)),
				},
				{ merge: true }
			);

			// Update my SoC if I was the buyer
			if (side === "buy") {
				tx.set(
					meBatteryRef,
					{ socKwh: Number(mySoc.toFixed(3)) },
					{ merge: true }
				);
			}

			// Create my order if remainder
			if (myQtyOpen > 1e-9) {
				tx.set(db.collection("orders").doc(myOrderId), {
					uid: me,
					side,
					qtyKwhOpen: Number(myQtyOpen.toFixed(3)),
					price: Number(price.toFixed(2)),
					status: "open",
					createdAt: nowTs(),
				});
			}

			return {
				ok: true,
				filled: qty - myQtyOpen,
				remaining: myQtyOpen,
				orderId: myQtyOpen > 0 ? myOrderId : null,
			};
		});

		if (!out.ok) return res.status(400).json(out);
		return res.json(out);
	} catch (e) {
		console.error("placeOrder error", e);
		return res.status(500).json({ ok: false, error: String(e) });
	}
});

// POST /market/cancelOrder { orderId }
app.post("/market/cancelOrder", async (req, res) => {
	console.log("Cancel Order called");
	try {
		const me = await getUidFromAuthHeader(req);
		if (!me) return res.status(401).json({ error: "unauthenticated" });

		const orderId = String(req.body?.orderId || "");
		if (!orderId) return res.status(400).json({ error: "invalid_input" });

		const out = await db.runTransaction(async (tx) => {
			const orderRef = db.collection("orders").doc(orderId);
			const snap = await tx.get(orderRef);
			if (!snap.exists) return { ok: false, error: "not_found" };
			const o = snap.data();
			if (o.uid !== me) return { ok: false, error: "forbidden" };
			if (o.status !== "open") return { ok: false, error: "not_open" };

			if (o.side === "sell") {
				// release energy reservation
				const batRef = db
					.collection("users")
					.doc(me)
					.collection("battery")
					.doc("main");
				const bat = await tx.get(batRef);
				let resSell = bat.exists ? Number(bat.data().reserveSellKwh || 0) : 0;
				resSell = Math.max(0, resSell - Number(o.qtyKwhOpen || 0));
				tx.set(
					batRef,
					{ reserveSellKwh: Number(resSell.toFixed(3)) },
					{ merge: true }
				);
			} else {
				// buy: release reserved coins = remainingQty * limitPrice
				const walRef = db
					.collection("users")
					.doc(me)
					.collection("wallet")
					.doc("main");
				const wal = await tx.get(walRef);
				let bal = wal.exists ? Number(wal.data().balanceCoins || 0) : 0;
				let resv = wal.exists ? Number(wal.data().reservedBuyCoins || 0) : 0;

				const release = Number(o.qtyKwhOpen || 0) * Number(o.price || 0);
				resv = Math.max(0, resv - release);
				bal += release;

				tx.set(
					walRef,
					{
						balanceCoins: Number(bal.toFixed(2)),
						reservedBuyCoins: Number(resv.toFixed(2)),
					},
					{ merge: true }
				);
			}

			tx.update(orderRef, { status: "cancelled" });
			return { ok: true };
		});

		if (!out.ok) return res.status(400).json(out);
		return res.json(out);
	} catch (e) {
		console.error("cancelOrder error", e);
		return res.status(500).json({ ok: false, error: String(e) });
	}
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Energy backend listening on :${port}`));
