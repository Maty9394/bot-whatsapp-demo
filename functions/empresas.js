const {FieldValue} = require("firebase-admin/firestore");

const {RUBROS} = require("./rubros");

const POLITICA_URL = "https://bot-whatsapp-demo-9c4c8.web.app/privacidad.html";
const ZONA_DEFAULT = "America/Argentina/Buenos_Aires";

// Error con el codigo que usa HttpsError, para devolverlo tal cual al panel.
const fallo = (http, message) =>
  Object.assign(new Error(message), {http, code: http});

const slug = (s) => s
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 40);

const bienvenida = (nombre, turnos) =>
  `¡Hola! Soy el asistente virtual de ${nombre}. Al continuar aceptás que ` +
  `usemos tu número y nombre solo para gestionar tus ${turnos}. ` +
  `Más info: ${POLITICA_URL}`;

const zonaValida = (z) => {
  try {
    new Intl.DateTimeFormat("es-AR", {timeZone: z});
    return true;
  } catch (e) {
    return false;
  }
};

const validar = (d) => {
  const nombre = String(d.nombre || "").trim();
  const email = String(d.email || "").trim().toLowerCase();
  const password = String(d.password || "");
  const phoneId = String(d.phoneId || "").trim();
  const zona = String(d.zonaHoraria || ZONA_DEFAULT);
  const id = slug(nombre);
  const rubro = String(d.rubro || "otro");
  if (!RUBROS[rubro]) {
    throw fallo("invalid-argument", "El rubro no es válido.");
  }

  if (nombre.length < 3 || nombre.length > 80 || !id) {
    throw fallo("invalid-argument",
        "El nombre debe tener entre 3 y 80 caracteres.");
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw fallo("invalid-argument", "El email no es válido.");
  }
  if (password.length < 8) {
    throw fallo("invalid-argument",
        "La contraseña debe tener al menos 8 caracteres.");
  }
  if (phoneId && !/^\d{5,20}$/.test(phoneId)) {
    throw fallo("invalid-argument",
        "El ID del número de WhatsApp debe tener solo dígitos.");
  }
  if (!zonaValida(zona)) {
    throw fallo("invalid-argument", "La zona horaria no es válida.");
  }
  return {
    id, nombre, email, password, phoneId, zona, rubro,
    direccion: String(d.direccion || "").trim().slice(0, 120),
  };
};

const cargarEjemplos = (batch, ref, rubro, conObras) => {
  const ej = RUBROS[rubro].ejemplos;
  ej.servicios.forEach(([id, nombre, duracionMin, precio]) =>
    batch.set(ref.collection("servicios").doc(id),
        {nombre, duracionMin, precio}));
  batch.set(ref.collection("profesionales").doc("ejemplo"), {
    nombre: ej.profesional[0],
    especialidad: ej.profesional[1],
    serviciosIds: ej.servicios.map((x) => x[0]),
    horarios: [1, 2, 3, 4, 5].map((dia) =>
      ({dia, desde: "09:00", hasta: "13:00"})),
    activo: true,
  });
  if (conObras) {
    ["OSDE", "Swiss Medical", "Galeno"].forEach((nombre) =>
      batch.set(ref.collection("obrasSociales").doc(slug(nombre)),
          {nombre, aceptada: true}));
  }
};

// Respuestas rapidas para el chat del panel; cada empresa las edita.
const respuestasBase = (direccion) => [
  ...(direccion ?
    [["direccion", "Dirección", `Estamos en ${direccion}.`]] : []),
  ["momento", "Un momento",
    "Dame un momento que lo reviso y te respondo."],
  ["gracias", "Gracias",
    "¡Gracias por escribirnos! Cualquier cosa, estamos a disposición."],
];

const altaEmpresa = async (db, auth, datos) => {
  const v = validar(datos);

  let id = v.id;
  for (let n = 2; (await db.doc(`empresas/${id}`).get()).exists; n++) {
    if (n > 50) throw fallo("already-exists", "Ya existe una empresa igual.");
    id = `${v.id}-${n}`;
  }

  if (v.phoneId) {
    const prev = (await db.doc(`numeros/${v.phoneId}`).get()).data();
    const usada = prev?.empresaId &&
      (await db.doc(`empresas/${prev.empresaId}`).get()).exists;
    if (usada) {
      throw fallo("already-exists",
          "Ese número ya está asignado a otra empresa.");
    }
  }

  let user;
  try {
    user = await auth.createUser({
      email: v.email, password: v.password, displayName: v.nombre,
    });
  } catch (e) {
    if (e.code === "auth/email-already-exists") {
      throw fallo("already-exists", "Ya existe un usuario con ese email.");
    }
    throw e;
  }

  const ref = db.doc(`empresas/${id}`);
  const batch = db.batch();
  batch.set(ref, {
    nombre: v.nombre,
    direccion: v.direccion,
    zonaHoraria: v.zona,
    rubro: v.rubro,
    etiquetas: RUBROS[v.rubro].etiquetas,
    bienvenida: bienvenida(v.nombre, RUBROS[v.rubro].etiquetas.turno.p),
    obrasSociales: datos.obrasSociales === true,
    activa: true,
    creadaAt: FieldValue.serverTimestamp(),
  });
  respuestasBase(v.direccion).forEach(([clave, titulo, texto]) =>
    batch.set(ref.collection("respuestas").doc(clave), {titulo, texto}));
  if (v.phoneId) batch.set(db.doc(`numeros/${v.phoneId}`), {empresaId: id});
  batch.set(db.doc(`usuarios/${user.uid}`), {empresaId: id, rol: "admin"});
  if (datos.ejemplos === true) {
    cargarEjemplos(batch, ref, v.rubro, datos.obrasSociales === true);
  }

  try {
    await batch.commit();
  } catch (e) {
    await auth.deleteUser(user.uid).catch(() => {});
    throw e;
  }
  return {empresaId: id, uid: user.uid};
};

// Lee o cambia el acceso (email y contraseña) del administrador de una
// empresa. Sin email ni contraseña solo devuelve el email actual.
const accesoAdmin = async (db, auth, datos) => {
  const eid = String(datos.empresaId || "");
  if (!eid) throw fallo("invalid-argument", "Falta la empresa.");
  const q = await db.collection("usuarios")
      .where("empresaId", "==", eid).where("rol", "==", "admin").limit(1).get();
  if (q.empty) throw fallo("not-found", "La empresa no tiene administrador.");
  const uid = q.docs[0].id;

  const email = String(datos.email || "").trim().toLowerCase();
  const password = String(datos.password || "");
  const cambios = {};
  if (email) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw fallo("invalid-argument", "El email no es válido.");
    }
    cambios.email = email;
  }
  if (password) {
    if (password.length < 8) {
      throw fallo("invalid-argument",
          "La contraseña debe tener al menos 8 caracteres.");
    }
    cambios.password = password;
  }
  if (Object.keys(cambios).length) {
    try {
      await auth.updateUser(uid, cambios);
    } catch (e) {
      if (e.code === "auth/email-already-exists") {
        throw fallo("already-exists", "Ya existe un usuario con ese email.");
      }
      throw e;
    }
  }
  return {email: (await auth.getUser(uid)).email};
};

module.exports = {altaEmpresa, accesoAdmin, slug};
