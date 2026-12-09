const crypto = require("crypto");
const {FieldValue} = require("firebase-admin/firestore");
const {fallo, acceso, rolDe} = require("./acceso");

// Google Calendar por profesional: cada profesional conecta su cuenta de
// Google (OAuth) y sus turnos aparecen en su calendario. Es de una sola via:
// el sistema escribe en el calendario, no lee nada de el.
//
// El token de acceso offline (refresh token) se guarda cifrado en
// empresas/{eid}/googleTokens/{profesionalId}, una coleccion que el navegador
// no puede leer.

const SCOPES = "openid email https://www.googleapis.com/auth/calendar.events";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const ESTADOS_CON_EVENTO = ["reservado", "confirmado", "asistio"];
const VIGENCIA_ESTADO_MS = 10 * 60 * 1000;

// Sitios desde los que se puede conectar (donde esta alojado el panel).
const origenValido = (o) =>
  /^https:\/\/[a-z0-9.-]+\.(web\.app|firebaseapp\.com|com\.ar)$/.test(o) ||
  /^http:\/\/localhost:\d{2,5}$/.test(o);

// ---- cifrado del token (AES-256-GCM) ----
const clave = (k) => crypto.createHash("sha256").update(String(k)).digest();
const cifrar = (texto, k) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", clave(k), iv);
  const ct = Buffer.concat([c.update(texto, "utf8"), c.final()]);
  return ["v1", iv, c.getAuthTag(), ct].map((x) =>
    Buffer.isBuffer(x) ? x.toString("base64") : x).join(".");
};
const descifrar = (valor, k) => {
  const [v, iv, tag, ct] = String(valor).split(".");
  if (v !== "v1") throw new Error("formato de token desconocido");
  const d = crypto.createDecipheriv("aes-256-gcm", clave(k),
      Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()])
      .toString("utf8");
};

const post = async (deps, url, datos) => {
  const r = await deps.fetch(url, {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams(datos).toString(),
  });
  return {ok: r.ok, status: r.status, json: await r.json().catch(() => ({}))};
};

// ---- conectar ----
const iniciar = async (db, deps, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  if (emp.googleCalendar !== true) {
    throw fallo("failed-precondition",
        "Google Calendar no está activado para esta empresa.");
  }
  const profId = String(d.profesionalId || "");
  const prof = (await db.doc(`empresas/${eid}/profesionales/${profId}`)
      .get()).data();
  if (!prof) throw fallo("not-found", "El profesional no existe.");
  if (rolDe(yo) === "profesional" && yo.profesionalId !== profId) {
    throw fallo("permission-denied",
        "Solo podés conectar tu propio calendario.");
  }
  const origen = String(d.origen || "");
  if (!origenValido(origen)) {
    throw fallo("invalid-argument", "Origen no permitido.");
  }
  const nonce = crypto.randomBytes(24).toString("hex");
  await db.doc(`oauthEstados/${nonce}`).set({
    eid, profId, uid, origen,
    expira: Date.now() + VIGENCIA_ESTADO_MS,
  });
  const url = AUTH_URL + "?" + new URLSearchParams({
    client_id: deps.clientId, redirect_uri: `${origen}/google/callback`,
    response_type: "code", scope: SCOPES, access_type: "offline",
    prompt: "consent", state: nonce,
  }).toString();
  return {url};
};

// Vuelta desde Google. Devuelve la direccion a la que mandar al navegador.
const volver = async (db, deps, q) => {
  const estado = String(q.state || "");
  if (!/^[0-9a-f]{48}$/.test(estado)) return null;
  const ref = db.doc(`oauthEstados/${estado}`);
  const e = (await ref.get()).data();
  if (!e) return null;
  await ref.delete(); // se usa una sola vez
  const panel = `${e.origen}/panel/`;
  if (e.expira < Date.now() || q.error || !q.code) {
    return `${panel}?google=error`;
  }
  const r = await post(deps, TOKEN_URL, {
    code: String(q.code), client_id: deps.clientId,
    client_secret: deps.clientSecret,
    redirect_uri: `${e.origen}/google/callback`,
    grant_type: "authorization_code",
  });
  if (!r.ok || !r.json.refresh_token) return `${panel}?google=error`;
  let email = "";
  try {
    email = JSON.parse(Buffer.from(
        r.json.id_token.split(".")[1], "base64url").toString()).email || "";
  } catch (x) {/* el correo es solo para mostrar */}
  const base = `empresas/${e.eid}`;
  await db.doc(`${base}/googleTokens/${e.profId}`).set({
    refresh: cifrar(r.json.refresh_token, deps.claveToken),
    email, at: FieldValue.serverTimestamp(),
  });
  await db.doc(`${base}/profesionales/${e.profId}`)
      .set({gcalConectado: true, gcalEmail: email}, {merge: true});
  await subirFuturos(db, deps, e.eid, e.profId);
  return `${panel}?google=ok`;
};

const desconectar = async (db, deps, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  const profId = String(d.profesionalId || "");
  if (rolDe(yo) === "profesional" && yo.profesionalId !== profId) {
    throw fallo("permission-denied",
        "Solo podés desconectar tu propio calendario.");
  }
  const ref = db.doc(`empresas/${eid}/googleTokens/${profId}`);
  const t = (await ref.get()).data();
  if (t) {
    try {
      await post(deps, REVOKE_URL,
          {token: descifrar(t.refresh, deps.claveToken)});
    } catch (x) {/* si ya no vale, igual se borra */}
    await ref.delete();
  }
  await db.doc(`empresas/${eid}/profesionales/${profId}`).set({
    gcalConectado: false, gcalEmail: FieldValue.delete(),
  }, {merge: true});
  return {ok: true};
};

// ---- acceso a la API ----
const memoria = new Map(); // access tokens de corta vida
const tokenDe = async (db, deps, eid, profId) => {
  const ref = db.doc(`empresas/${eid}/googleTokens/${profId}`);
  const t = (await ref.get()).data();
  if (!t) return null;
  const k = `${eid}/${profId}`;
  const m = memoria.get(k);
  if (m && m.vence > Date.now() + 60000) return m.token;
  const r = await post(deps, TOKEN_URL, {
    client_id: deps.clientId, client_secret: deps.clientSecret,
    refresh_token: descifrar(t.refresh, deps.claveToken),
    grant_type: "refresh_token",
  });
  if (!r.ok) {
    if (r.json.error === "invalid_grant") {
      // La persona revoco el acceso desde su cuenta de Google.
      await ref.delete();
      await db.doc(`empresas/${eid}/profesionales/${profId}`).set({
        gcalConectado: false, gcalEmail: FieldValue.delete(),
      }, {merge: true});
    }
    return null;
  }
  memoria.set(k, {token: r.json.access_token,
    vence: Date.now() + (r.json.expires_in || 3000) * 1000});
  return r.json.access_token;
};

const llamar = (deps, token, metodo, id, cuerpo) =>
  deps.fetch(id ? `${API}/${encodeURIComponent(id)}` : API, {
    method: metodo,
    headers: {"Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"},
    ...(cuerpo ? {body: JSON.stringify(cuerpo)} : {}),
  });

const evento = async (db, eid, id, t, zona) => {
  const cli = (await db.doc(`empresas/${eid}/clientes/${t.clienteId}`)
      .get()).data();
  const iso = (ts) => new Date(ts.toMillis()).toISOString();
  return {
    summary: `${t.servicioNombre || "Turno"} — ${cli?.nombre || "Paciente"}`,
    description: "Agendado en Nexum Salud.",
    start: {dateTime: iso(t.inicio), timeZone: zona},
    end: {dateTime: iso(t.fin), timeZone: zona},
    extendedProperties: {private: {nexumTurno: id}},
  };
};

const borrarEvento = async (db, deps, eid, profId, eventId) => {
  const token = await tokenDe(db, deps, eid, profId);
  if (!token) return;
  const r = await llamar(deps, token, "DELETE", eventId);
  if (!r.ok && r.status !== 404 && r.status !== 410) {
    throw new Error(`Google respondió ${r.status} al borrar el evento`);
  }
};

const IGNORAR = ["gcalEventId", "gcalProfId"];
const sinGcal = (t) => {
  const c = {...t};
  IGNORAR.forEach((k) => delete c[k]);
  return JSON.stringify(c, (k, v) => v?.toMillis ? v.toMillis() : v);
};

// Mantiene el calendario del profesional al dia con un turno. `antes` y
// `despues` son los datos del turno (o undefined si no existia / se borro).
const sincronizar = async (db, deps, eid, id, antes, despues) => {
  const emp = (await db.doc(`empresas/${eid}`).get()).data();
  if (emp?.googleCalendar !== true) return;
  // Si solo cambiaron los datos de Google (los escribimos nosotros), no hay
  // nada que hacer.
  if (antes && despues && sinGcal(antes) === sinGcal(despues)) return;
  const ref = db.doc(`empresas/${eid}/turnos/${id}`);
  const actual = despues || antes || {};
  const quiere = !!despues && ESTADOS_CON_EVENTO.includes(despues.estado) &&
    !String(despues.clienteId || "").startsWith("sim_");
  const eventId = actual.gcalEventId;
  const profAnterior = actual.gcalProfId;

  if (eventId && (!quiere || profAnterior !== despues.profesionalId)) {
    await borrarEvento(db, deps, eid, profAnterior, eventId);
    if (despues) {
      await ref.update({gcalEventId: FieldValue.delete(),
        gcalProfId: FieldValue.delete()});
    }
    if (!quiere) return;
  }
  if (!quiere) return;
  const token = await tokenDe(db, deps, eid, despues.profesionalId);
  if (!token) return;
  const cuerpo = await evento(db, eid, id, despues, emp.zonaHoraria ||
    "America/Argentina/Buenos_Aires");
  if (eventId && profAnterior === despues.profesionalId) {
    const r = await llamar(deps, token, "PATCH", eventId, cuerpo);
    if (r.ok) return;
    if (r.status !== 404 && r.status !== 410) {
      throw new Error(`Google respondió ${r.status} al actualizar`);
    }
  }
  const r = await llamar(deps, token, "POST", null, cuerpo);
  if (!r.ok) throw new Error(`Google respondió ${r.status} al crear`);
  const nuevo = await r.json();
  await ref.update({gcalEventId: nuevo.id, gcalProfId: despues.profesionalId});
};

// Al conectar, sube los turnos que ya tiene agendados hacia adelante.
const subirFuturos = async (db, deps, eid, profId) => {
  const snap = await db.collection(`empresas/${eid}/turnos`)
      .where("profesionalId", "==", profId).get();
  const ahora = Date.now();
  for (const d of snap.docs) {
    const t = d.data();
    if (t.inicio.toMillis() < ahora || t.gcalEventId) continue;
    await sincronizar(db, deps, eid, d.id, {...t, _x: 1}, t);
  }
};

module.exports = {
  iniciar, volver, desconectar, sincronizar, cifrar, descifrar, origenValido,
};
