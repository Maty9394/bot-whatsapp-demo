const {onRequest} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");
const {initializeApp} = require("firebase-admin/app");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {TOKEN} = require("./wa");
const {procesar} = require("./flujo");
const {enviarRecordatorios} = require("./recordatorios");

initializeApp();
const db = getFirestore();
const VERIFY = defineSecret("WA_VERIFY_TOKEN");

exports.whatsapp = onRequest({secrets: [VERIFY, TOKEN]}, async (req, res) => {
  if (req.method === "GET") {
    if (req.query["hub.verify_token"] === VERIFY.value()) {
      return res.status(200).send(req.query["hub.challenge"]);
    }
    return res.sendStatus(403);
  }

  const value = req.body?.entry?.[0]?.changes?.[0]?.value;
  const msg = value?.messages?.[0];
  if (!msg) return res.sendStatus(200);

  const phoneId = value.metadata.phone_number_id;
  const from = msg.from;

  const num = await db.doc(`numeros/${phoneId}`).get();
  if (!num.exists) {
    logger.warn("Número sin consultorio", {phoneId});
    return res.sendStatus(200);
  }
  const cid = num.data().consultorioId;

  // Evita procesar dos veces el mismo mensaje si Meta reintenta
  const msgId = msg.id.replace(/[^A-Za-z0-9._=-]/g, "_");
  try {
    await db.doc(`procesados/${msgId}`).create({
      at: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    if (e.code === 6) return res.sendStatus(200);
    throw e;
  }

  const convRef = db.doc(`consultorios/${cid}/conversaciones/${from}`);
  const conv = (await convRef.get()).data();
  const opcion = msg.interactive?.list_reply?.id ||
    msg.interactive?.button_reply?.id ||
    msg.button?.payload || "";
  const raw = (msg.text?.body || "").trim();
  logger.info("Mensaje", {cid, tipo: msg.type, opcion});

  // Si está derivada a la secretaria, el bot calla salvo que pida el menú
  const pideMenu = ["menu", "menú"].includes(raw.toLowerCase());
  if (conv?.derivada && !opcion && !pideMenu) {
    return res.sendStatus(200);
  }

  const cons = (await db.doc(`consultorios/${cid}`).get()).data();
  const c = {db, cid, phoneId, from, cons, opcion, raw};
  const r = (await procesar(c, msg, conv)) || {};

  await convRef.set({
    derivada: r.derivada === true,
    pendiente: r.pendiente || FieldValue.delete(),
    actualizadoAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  res.sendStatus(200);
});

// Cada 15 minutos avisa de los turnos que empiezan en unas 24 horas
exports.recordatorios = onSchedule({
  schedule: "every 15 minutes",
  timeZone: "America/Argentina/Buenos_Aires",
  secrets: [TOKEN],
}, async () => {
  await enviarRecordatorios(db);
});
