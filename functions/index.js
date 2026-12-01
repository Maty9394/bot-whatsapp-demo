const {onRequest} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");
const {initializeApp} = require("firebase-admin/app");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

const VERIFY = defineSecret("WA_VERIFY_TOKEN");
const TOKEN = defineSecret("WA_TOKEN");
const GRAPH = "https://graph.facebook.com/v25.0";

const enviar = async (phoneId, to, payload) => {
  const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${TOKEN.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/^549/, "54"),
      ...payload,
    }),
  });
  if (!r.ok) {
    logger.error("Error de Meta", {status: r.status, body: await r.text()});
  }
};

const enviarTexto = (phoneId, to, body) =>
  enviar(phoneId, to, {type: "text", text: {body}});

const enviarMenu = (phoneId, to, intro) =>
  enviar(phoneId, to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: {text: intro},
      action: {
        button: "Ver opciones",
        sections: [{
          title: "Menú",
          rows: [
            {id: "turno", title: "Sacar turno"},
            {id: "mis_turnos", title: "Mis turnos"},
            {id: "precios", title: "Precios y obras sociales"},
            {id: "secretaria", title: "Hablar con secretaría"},
          ],
        }],
      },
    },
  });

const textoPrecios = async (cid) => {
  const base = db.doc(`consultorios/${cid}`);
  const [pr, os] = await Promise.all([
    base.collection("practicas").get(),
    base.collection("obrasSociales").where("aceptada", "==", true).get(),
  ]);
  const lineas = pr.docs.map((d) => {
    const p = d.data();
    const precio = p.precio.toLocaleString("es-AR");
    return `• ${p.nombre} (${p.duracionMin} min): $${precio}`;
  });
  const obras = os.docs.map((d) => d.data().nombre).join(", ");
  return "*Consulta particular*\n" + lineas.join("\n") +
    "\n\n*Obras sociales*\n" + obras;
};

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
    msg.interactive?.button_reply?.id || "";
  const texto = (msg.text?.body || "").trim().toLowerCase();
  logger.info("Mensaje", {cid, tipo: msg.type, opcion});

  // Si está derivada a la secretaria, el bot calla salvo que pida el menú
  if (conv?.derivada && !opcion && !["menu", "menú"].includes(texto)) {
    return res.sendStatus(200);
  }

  const cons = (await db.doc(`consultorios/${cid}`).get()).data();
  let derivada = false;

  if (!conv) {
    await enviarTexto(phoneId, from, cons.bienvenida);
    await enviarMenu(phoneId, from, "¿En qué te puedo ayudar?");
  } else if (opcion === "precios") {
    await enviarTexto(phoneId, from, await textoPrecios(cid));
    await enviarMenu(phoneId, from, "¿Te ayudo con algo más?");
  } else if (opcion === "turno" || opcion === "mis_turnos") {
    await enviarTexto(phoneId, from, "Esta opción estará disponible pronto.");
    await enviarMenu(phoneId, from, "Mientras tanto, elegí otra opción:");
  } else if (opcion === "secretaria") {
    derivada = true;
    await enviarTexto(phoneId, from,
        "Listo, avisamos a la secretaría. Te responde por este chat. " +
        "Para volver al menú, escribí *menú*.");
  } else {
    await enviarMenu(phoneId, from, "Elegí una opción del menú:");
  }

  await convRef.set({
    estado: "menu",
    derivada,
    actualizadoAt: FieldValue.serverTimestamp(),
  }, {merge: true});
  res.sendStatus(200);
});

// TEMPORAL: carga el consultorio demo. Borrar después de usarla.
exports.seedDemo = onRequest({secrets: [VERIFY]}, async (req, res) => {
  if (req.get("x-seed-key") !== VERIFY.value()) return res.sendStatus(403);

  const lv = (desde, hasta) =>
    [1, 2, 3, 4, 5].map((dia) => ({dia, desde, hasta}));
  const base = db.doc("consultorios/demo");
  const batch = db.batch();

  batch.set(db.doc("numeros/1494901333701926"), {consultorioId: "demo"});
  batch.set(base, {
    nombre: "Consultorio Demo",
    direccion: "Av. Siempre Viva 742, Mar del Plata",
    zonaHoraria: "America/Argentina/Buenos_Aires",
    bienvenida: "¡Hola! Soy el asistente virtual de Consultorio Demo. " +
      "Al continuar aceptás que usemos tu número y nombre solo para " +
      "gestionar tus turnos. Más info: " +
      "https://bot-whatsapp-demo-9c4c8.web.app/privacidad.html",
  });
  batch.set(base.collection("profesionales").doc("gomez"), {
    nombre: "Dra. Laura Gómez",
    especialidad: "Clínica médica",
    practicasIds: ["consulta-clinica", "control"],
    horarios: lv("09:00", "13:00"),
    activo: true,
  });
  batch.set(base.collection("profesionales").doc("perez"), {
    nombre: "Lic. Martín Pérez",
    especialidad: "Kinesiología",
    practicasIds: ["sesion-kinesio"],
    horarios: lv("14:00", "19:00"),
    activo: true,
  });

  const practicas = {
    "consulta-clinica": {
      nombre: "Consulta clínica", duracionMin: 30, precio: 25000,
    },
    "control": {nombre: "Control", duracionMin: 15, precio: 15000},
    "sesion-kinesio": {
      nombre: "Sesión de kinesiología", duracionMin: 45, precio: 20000,
    },
  };
  Object.entries(practicas).forEach(([id, p]) =>
    batch.set(base.collection("practicas").doc(id), p));

  [
    {nombre: "OSDE", aceptada: true},
    {nombre: "Swiss Medical", aceptada: true},
    {nombre: "Galeno", aceptada: true},
    {nombre: "Medifé", aceptada: false},
  ].forEach((o) => batch.set(base.collection("obrasSociales").doc(), o));

  await batch.commit();
  res.send("ok");
});
