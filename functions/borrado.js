const {FieldValue} = require("firebase-admin/firestore");
const {acceso, fallo, exigir, rolDe} = require("./acceso");

// Borrado definitivo de datos (Anexo I, punto F). Se hace desde el servidor
// para que sea completo: la ficha, los turnos, los packs, las conversaciones
// y todo lo que cuelga del paciente. Las copias de respaldo conservan el dato
// hasta que vencen por antiguedad.

// Colecciones de la empresa que guardan el telefono del paciente en clienteId.
const POR_CLIENTE = ["turnos", "packs", "espera", "series", "recontactos"];

const ultimos = (t) => `…${String(t).slice(-4)}`;

// Borra los archivos de Storage bajo un prefijo. Si Storage todavia no esta
// activado en el proyecto no hay nada que borrar.
const borrarArchivos = async (bucket, prefijo) => {
  if (!bucket) return;
  try {
    await bucket.deleteFiles({prefix: prefijo});
  } catch (e) {
    if (e.code !== 404) throw e;
  }
};

// Borra a un paciente y todo lo suyo. Solo el administrador, y tiene que
// escribir el telefono para confirmar.
const eliminarPaciente = async (db, uid, d, bucket) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const tel = String(d.clienteId || "").replace(/\D/g, "");
  if (!tel) throw fallo("invalid-argument", "Falta el paciente.");
  if (String(d.confirmar || "").replace(/\D/g, "") !== tel) {
    throw fallo("failed-precondition",
        "Para confirmar, escribí el teléfono completo del paciente.");
  }
  const base = `empresas/${eid}`;
  const refs = [db.doc(`${base}/clientes/${tel}`),
    db.doc(`${base}/conversaciones/${tel}`)];
  const cuenta = {};
  for (const col of POR_CLIENTE) {
    const q = await db.collection(`${base}/${col}`)
        .where("clienteId", "==", tel).get();
    cuenta[col] = q.size;
    q.docs.forEach((x) => refs.push(x.ref));
  }
  for (const r of refs) await db.recursiveDelete(r);
  await borrarArchivos(bucket, `${base}/adjuntos/${tel}/`);
  // Queda constancia de que se borro, sin guardar el telefono completo.
  await db.collection(`${base}/auditoria`).add({
    uid, rol: rolDe(yo), accion: "eliminar_paciente", tipo: "paciente",
    objeto: ultimos(tel), detalle: `turnos ${cuenta.turnos || 0}`,
    at: FieldValue.serverTimestamp(),
  });
  return {ok: true, borrados: cuenta};
};

// Borra una empresa entera: sus datos, su numero de WhatsApp y los usuarios
// de su personal (tambien en Authentication). Solo el superadmin, y tiene que
// escribir el identificador de la empresa.
const eliminarEmpresa = async (db, auth, uid, d, bucket) => {
  const yo = (await db.doc(`usuarios/${uid}`).get()).data();
  if (yo?.rol !== "superadmin") {
    throw fallo("permission-denied", "No tenés permiso.");
  }
  const eid = String(d.empresaId || "");
  if (!eid) throw fallo("invalid-argument", "Falta la empresa.");
  const ref = db.doc(`empresas/${eid}`);
  const emp = await ref.get();
  if (!emp.exists) throw fallo("not-found", "La empresa no existe.");
  if (String(d.confirmar || "").trim() !== eid) {
    throw fallo("failed-precondition",
        "Para confirmar, escribí el identificador de la empresa.");
  }
  const usuarios = await db.collection("usuarios")
      .where("empresaId", "==", eid).get();
  const numeros = await db.collection("numeros")
      .where("empresaId", "==", eid).get();
  for (const u of usuarios.docs) {
    try {
      await auth.deleteUser(u.id);
    } catch (e) {
      if (e.code !== "auth/user-not-found") throw e;
    }
    await u.ref.delete();
  }
  for (const n of numeros.docs) await n.ref.delete();
  await db.recursiveDelete(ref);
  await borrarArchivos(bucket, `empresas/${eid}/`);
  // Constancia global: sin datos de pacientes.
  await db.collection("registroBorrados").add({
    tipo: "empresa", empresaId: eid, nombre: emp.data().nombre || "",
    usuarios: usuarios.size, por: uid, at: FieldValue.serverTimestamp(),
  });
  return {ok: true, usuarios: usuarios.size};
};

module.exports = {eliminarPaciente, eliminarEmpresa};
