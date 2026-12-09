const crypto = require("crypto");
const {FieldValue} = require("firebase-admin/firestore");
const {acceso, fallo, exigir, rolDe} = require("./acceso");

// Archivos del paciente (estudios, ordenes, informes). Se guardan en Storage,
// que no se abre al navegador: todo pasa por estas funciones, que controlan
// el acceso, validan el archivo y dejan constancia de cada subida, lectura y
// borrado.

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_POR_PACIENTE = 30;

const ultimos = (t) => `…${String(t).slice(-4)}`;

// Tipo real del archivo segun su contenido (no se confia en lo que declara el
// navegador). Solo PDF e imagenes.
const tipoReal = (b) => {
  if (b.length > 4 && b.subarray(0, 4).toString() === "%PDF") {
    return "application/pdf";
  }
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg";
  }
  if (b.length > 8 && b.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (b.length > 12 && b.subarray(0, 4).toString() === "RIFF" &&
      b.subarray(8, 12).toString() === "WEBP") {
    return "image/webp";
  }
  return null;
};

const telDe = (d) => {
  const tel = String(d.clienteId || "").replace(/\D/g, "");
  if (!tel) throw fallo("invalid-argument", "Falta el paciente.");
  return tel;
};

const constancia = (db, eid, uid, yo, accion, tel, detalle) =>
  db.collection(`empresas/${eid}/auditoria`).add({
    uid, email: yo.email || "", rol: rolDe(yo), accion, tipo: "adjunto",
    objeto: ultimos(tel), detalle: String(detalle).slice(0, 160),
    at: FieldValue.serverTimestamp(),
  });

const hayBucket = (bucket) => {
  if (!bucket) {
    throw fallo("failed-precondition",
        "El almacenamiento de archivos todavía no está activado.");
  }
};

const subir = async (db, bucket, uid, d) => {
  hayBucket(bucket);
  const {eid, yo} = await acceso(db, uid, d);
  const tel = telDe(d);
  const nombre = String(d.nombre || "").trim().slice(0, 80);
  if (!nombre) throw fallo("invalid-argument", "Falta el nombre del archivo.");
  const nota = String(d.nota || "").trim().slice(0, 120);
  const cli = await db.doc(`empresas/${eid}/clientes/${tel}`).get();
  if (!cli.exists) throw fallo("not-found", "El paciente no existe.");
  const buf = Buffer.from(String(d.datos || ""), "base64");
  if (!buf.length) throw fallo("invalid-argument", "El archivo está vacío.");
  if (buf.length > MAX_BYTES) {
    throw fallo("invalid-argument", "El archivo pesa más de 8 MB.");
  }
  const tipo = tipoReal(buf);
  if (!tipo) {
    throw fallo("invalid-argument", "Solo se admiten PDF e imágenes " +
      "(JPG, PNG o WEBP).");
  }
  const cuantos = await db
      .collection(`empresas/${eid}/clientes/${tel}/adjuntos`).count().get();
  if (cuantos.data().count >= MAX_POR_PACIENTE) {
    throw fallo("failed-precondition",
        `Cada paciente admite hasta ${MAX_POR_PACIENTE} archivos.`);
  }
  const id = crypto.randomBytes(10).toString("hex");
  const ruta = `empresas/${eid}/adjuntos/${tel}/${id}`;
  await bucket.file(ruta).save(buf, {contentType: tipo, resumable: false});
  await db.doc(`empresas/${eid}/clientes/${tel}/adjuntos/${id}`).set({
    nombre, nota, tipo, tamano: buf.length, ruta, uid,
    por: yo.email || rolDe(yo), at: FieldValue.serverTimestamp(),
  });
  await constancia(db, eid, uid, yo, "adjunto_subir", tel, nombre);
  return {ok: true, id};
};

const ver = async (db, bucket, uid, d) => {
  hayBucket(bucket);
  const {eid, yo} = await acceso(db, uid, d);
  const tel = telDe(d);
  const id = String(d.id || "");
  const doc = (await db.doc(`empresas/${eid}/clientes/${tel}/adjuntos/${id}`)
      .get()).data();
  if (!doc) throw fallo("not-found", "El archivo no existe.");
  const [buf] = await bucket.file(doc.ruta).download();
  await constancia(db, eid, uid, yo, "adjunto_ver", tel, doc.nombre);
  return {nombre: doc.nombre, tipo: doc.tipo, datos: buf.toString("base64")};
};

const borrar = async (db, bucket, uid, d) => {
  hayBucket(bucket);
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const tel = telDe(d);
  const id = String(d.id || "");
  const ref = db.doc(`empresas/${eid}/clientes/${tel}/adjuntos/${id}`);
  const doc = (await ref.get()).data();
  if (!doc) throw fallo("not-found", "El archivo no existe.");
  try {
    await bucket.file(doc.ruta).delete();
  } catch (e) {
    if (e.code !== 404) throw e;
  }
  await ref.delete();
  await constancia(db, eid, uid, yo, "adjunto_borrar", tel, doc.nombre);
  return {ok: true};
};

module.exports = {subir, ver, borrar, tipoReal, MAX_BYTES};
