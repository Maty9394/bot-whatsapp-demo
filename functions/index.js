const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");
const {initializeApp} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const wa = require("./wa");
const {TOKEN} = wa;
const {procesar} = require("./flujo");
const {CLAVE: CLAVE_IA, probar} = require("./ia");
const {enviarRecordatorios} = require("./recordatorios");
const {enviarRecontactos} = require("./recontacto");
const {enviarEncuestas} = require("./encuestas");
const {exigir2fa} = require("./acceso");
const adjuntos = require("./adjuntos");
const gcal = require("./gcal");
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {getStorage} = require("firebase-admin/storage");
const {altaEmpresa, accesoAdmin} = require("./empresas");
const {textoEntrante, guardar, crearRegistro} = require("./registro");
const {enviarComoAgente} = require("./bandeja");
const panel = require("./panelTurnos");
const series = require("./series");
const cobros = require("./cobros");
const estadisticas = require("./estadisticas");
const equipo = require("./equipo");
const reservaWeb = require("./reservaWeb");
const borrado = require("./borrado");
const simulador = require("./simulador");

initializeApp();
const db = getFirestore();
const VERIFY = defineSecret("WA_VERIFY_TOKEN");
wa.registrar(crearRegistro(db));

exports.whatsapp = onRequest({
  secrets: [VERIFY, TOKEN, CLAVE_IA],
}, async (req, res) => {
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
  const eid = num.data()?.empresaId;
  if (!eid) {
    logger.warn("Número sin empresa", {phoneId});
    return res.sendStatus(200);
  }
  const empSnap = await db.doc(`empresas/${eid}`).get();
  const emp = empSnap.data();
  if (!emp || emp.activa === false) {
    logger.info("Empresa inexistente o pausada", {eid});
    return res.sendStatus(200);
  }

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

  const convRef = db.doc(`empresas/${eid}/conversaciones/${from}`);
  const conv = (await convRef.get()).data();
  const opcion = msg.interactive?.list_reply?.id ||
    msg.interactive?.button_reply?.id ||
    msg.button?.payload || "";
  const raw = (msg.text?.body || "").trim();
  logger.info("Mensaje", {eid, tipo: msg.type, opcion});

  // Guarda el mensaje del cliente para la bandeja del panel
  await guardar(db, eid, from, {
    dir: "in", origen: "cliente", texto: textoEntrante(msg),
  });

  // Si está derivada a una persona, el bot calla salvo que pida el menú
  const pideMenu = ["menu", "menú"].includes(raw.toLowerCase());
  if (conv?.derivada && !opcion && !pideMenu) {
    return res.sendStatus(200);
  }

  const c = {db, eid, phoneId, from, emp, opcion, raw};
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

// Una vez por dia avisa a los clientes que cumplieron el plazo de control.
exports.recontactos = onSchedule({
  schedule: "every day 10:00",
  timeZone: "America/Argentina/Buenos_Aires",
  secrets: [TOKEN],
}, async () => {
  const n = await enviarRecontactos(db);
  logger.info("Recontactos enviados", {n});
});

// Cada hora pregunta como fue la atencion a quienes asistieron hace unas horas.
exports.encuestas = onSchedule({
  schedule: "every 60 minutes",
  timeZone: "America/Argentina/Buenos_Aires",
  secrets: [TOKEN],
}, async () => {
  const n = await enviarEncuestas(db);
  logger.info("Encuestas enviadas", {n});
});

// Una vez por dia crea los turnos fijos de las proximas semanas.
exports.renovarSeries = onSchedule({
  schedule: "every day 03:00",
  timeZone: "America/Argentina/Buenos_Aires",
}, async () => {
  const n = await series.renovarSeries(db);
  logger.info("Turnos fijos creados", {n});
});

// Alta de una empresa nueva. Solo la puede usar el superadmin.
exports.crearEmpresa = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  const yo = await db.doc(`usuarios/${uid}`).get();
  if (yo.data()?.rol !== "superadmin") {
    throw new HttpsError("permission-denied", "No tenés permiso.");
  }
  try {
    return await altaEmpresa(db, getAuth(), req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error al crear empresa", {message: e.message});
    throw new HttpsError("internal", "No se pudo crear la empresa.");
  }
});

// Ver o cambiar el email y la contraseña del administrador de una empresa.
exports.accesoAdmin = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  const yo = await db.doc(`usuarios/${uid}`).get();
  if (yo.data()?.rol !== "superadmin") {
    throw new HttpsError("permission-denied", "No tenés permiso.");
  }
  try {
    return await accesoAdmin(db, getAuth(), req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error al cambiar acceso", {message: e.message});
    throw new HttpsError("internal", "No se pudo completar la acción.");
  }
});

// Escribir a un cliente desde el panel (bandeja de chats).
exports.enviarMensaje = onCall({secrets: [TOKEN]}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  try {
    return await enviarComoAgente(db, uid, req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error al enviar mensaje", {message: e.message});
    throw new HttpsError("internal", "No se pudo enviar el mensaje.");
  }
});

// Funciones del panel para agendar, mover y cancelar turnos. Avisan al
// cliente por WhatsApp, por eso necesitan el token.
// Administradores y superadmin: solo con sesión que pasó por el segundo paso.
const con2fa = async (uid, req) => {
  try {
    await exigir2fa(db, uid, req.auth.token);
  } catch (e) {
    throw new HttpsError(e.http, e.message);
  }
};

// El almacenamiento de archivos puede no estar activado todavia: sin bucket,
// los borrados lo saltean y las funciones de archivos avisan.
const bucket = () => {
  try {
    return getStorage().bucket();
  } catch (e) {
    return null;
  }
};

const delPanel = (fn, opciones = {}) =>
  onCall({secrets: [TOKEN], ...opciones}, async (req) => {
    const uid = req.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
    await con2fa(uid, req);
    try {
      return await fn(db, uid, req.data || {});
    } catch (e) {
      if (e.code && e.http) throw new HttpsError(e.http, e.message);
      logger.error("Error en el panel", {message: e.message});
      throw new HttpsError("internal", "No se pudo completar la acción.");
    }
  });

exports.horariosLibres = delPanel(panel.horariosLibres);
exports.crearTurno = delPanel(panel.crearTurno);
exports.reprogramarTurno = delPanel(panel.reprogramarTurno);
exports.cancelarTurno = delPanel(panel.cancelarTurno);
exports.crearSerie = delPanel(series.crearSerie);
exports.cancelarSerie = delPanel(series.cancelarSerie);
exports.registrarPago = delPanel(cobros.registrarPago);
exports.venderPack = delPanel(cobros.venderPack);
exports.anularPack = delPanel(cobros.anularPack);
exports.resumenGestion = delPanel(cobros.resumenGestion);
exports.estadisticas = delPanel(estadisticas.estadisticas);

// Reserva de turnos por web: funciones publicas (sin sesion) de la pagina
// /reservar. Solo responden si la empresa activo la reserva por web.
const publica = (fn, secretos = []) => onCall({secrets: secretos, cors: true},
    async (req) => {
      try {
        return await fn(db, req.data || {});
      } catch (e) {
        if (e.code && e.http) throw new HttpsError(e.http, e.message);
        logger.error("Error en la reserva web", {message: e.message});
        throw new HttpsError("internal", "No se pudo completar la acción.");
      }
    });
exports.webInfo = publica(reservaWeb.info);
exports.webHorarios = publica(reservaWeb.horarios);
exports.webReservar = publica(reservaWeb.reservar, [TOKEN]);

// Equipo de la empresa (solo el administrador): alta, cambio de rol y baja.
const delEquipo = (fn) => onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  try {
    return await fn(db, getAuth(), uid, req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error en el equipo", {message: e.message});
    throw new HttpsError("internal", "No se pudo completar la acción.");
  }
});
exports.listarEquipo = delEquipo(equipo.listarEquipo);
exports.crearMiembro = delEquipo(equipo.crearMiembro);
exports.cambiarMiembro = delEquipo(equipo.cambiarMiembro);
exports.quitarMiembro = delEquipo(equipo.quitarMiembro);

// Borrado definitivo de datos (Anexo I, punto F).
exports.eliminarPaciente = delPanel((db, uid, d) =>
  borrado.eliminarPaciente(db, uid, d, bucket()));
exports.eliminarEmpresa = delEquipo((db, auth, uid, d) =>
  borrado.eliminarEmpresa(db, auth, uid, d, bucket()));

// Chat de practica del asistente con IA (solapa Asistente del panel).
exports.probarAsistente = onCall({secrets: [CLAVE_IA]}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  try {
    return await probar(db, uid, req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error en el chat de práctica", {message: e.message});
    throw new HttpsError("internal", "No se pudo probar el asistente.");
  }
});

// Chat de prueba del bot (solapa Probar bot): corre el flujo real sin enviar
// nada por WhatsApp. Usa la IA si la empresa la tiene activa.
const delSimulador = (fn) => onCall({secrets: [CLAVE_IA]}, async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  await con2fa(uid, req);
  try {
    return await fn(db, uid, req.data || {});
  } catch (e) {
    if (e.code && e.http) throw new HttpsError(e.http, e.message);
    logger.error("Error en el simulador", {message: e.message});
    throw new HttpsError("internal", "No se pudo completar la prueba.");
  }
});

exports.simularBot = delSimulador(simulador.simular);
exports.reiniciarSimulacion = delSimulador(simulador.reiniciar);

// Archivos del paciente (estudios, ordenes). Viajan en base64, hasta 8 MB.
const GRANDE = {memory: "512MiB", timeoutSeconds: 120};
exports.subirAdjunto = delPanel((db, uid, d) =>
  adjuntos.subir(db, bucket(), uid, d), GRANDE);
exports.verAdjunto = delPanel((db, uid, d) =>
  adjuntos.ver(db, bucket(), uid, d), GRANDE);
exports.borrarAdjunto = delPanel((db, uid, d) =>
  adjuntos.borrar(db, bucket(), uid, d));

// Google Calendar por profesional. El cliente OAuth y la clave que cifra los
// tokens se cargan como secretos (ver docs/GOOGLE_CALENDAR.md).
const G_ID = defineSecret("GOOGLE_CLIENT_ID");
const G_SECRET = defineSecret("GOOGLE_CLIENT_SECRET");
const G_CLAVE = defineSecret("GOOGLE_TOKEN_KEY");
const gdeps = () => ({
  fetch: (...a) => fetch(...a),
  clientId: G_ID.value(),
  clientSecret: G_SECRET.value(),
  claveToken: G_CLAVE.value(),
});
const GSEC = {secrets: [TOKEN, G_ID, G_SECRET, G_CLAVE]};
exports.iniciarGoogle = delPanel((db, uid, d) =>
  gcal.iniciar(db, gdeps(), uid, d), GSEC);
exports.desconectarGoogle = delPanel((db, uid, d) =>
  gcal.desconectar(db, gdeps(), uid, d), GSEC);

exports.googleCallback = onRequest({secrets: [G_ID, G_SECRET, G_CLAVE]},
    async (req, res) => {
      try {
        const destino = await gcal.volver(db, gdeps(), req.query || {});
        if (!destino) return res.status(400).send("Solicitud inválida.");
        return res.redirect(302, destino);
      } catch (e) {
        logger.error("Error en googleCallback", {message: e.message});
        return res.status(500).send("No se pudo conectar con Google.");
      }
    });

exports.calendarioDeTurnos = onDocumentWritten(
    {document: "empresas/{eid}/turnos/{id}",
      secrets: [G_ID, G_SECRET, G_CLAVE]},
    async (ev) => {
      try {
        await gcal.sincronizar(db, gdeps(), ev.params.eid, ev.params.id,
            ev.data.before.data(), ev.data.after.data());
      } catch (e) {
        logger.error("Error al sincronizar con Google", {message: e.message});
      }
    });
