const {AsyncLocalStorage} = require("node:async_hooks");

// Modo de prueba del bot: mientras corre una simulacion, wa.js no envia nada
// a WhatsApp y deja los mensajes en `salida` para mostrarlos en el panel.
// Los telefonos de prueba empiezan con PREFIJO (nunca es un numero real), asi
// que cualquier aviso automatico a ellos tambien se descarta.
const almacen = new AsyncLocalStorage();
const PREFIJO = "sim_";

const esSimulado = (tel) => String(tel || "").startsWith(PREFIJO);

// Convierte lo que el bot mandaria a Meta en algo simple de mostrar.
const describir = (payload) => {
  if (payload.type === "text") {
    return {tipo: "texto", texto: payload.text.body};
  }
  if (payload.type === "template") {
    return {tipo: "plantilla", texto: `[Plantilla ${payload.template.name}]`};
  }
  const i = payload.interactive || {};
  if (i.type === "button") {
    return {
      tipo: "botones", texto: i.body.text,
      opciones: i.action.buttons.map((b) =>
        ({id: b.reply.id, titulo: b.reply.title})),
    };
  }
  if (i.type === "list") {
    return {
      tipo: "lista", texto: i.body.text, boton: i.action.button,
      opciones: i.action.sections.flatMap((s) => s.rows).map((r) =>
        ({id: r.id, titulo: r.title, detalle: r.description || ""})),
    };
  }
  return {tipo: "texto", texto: "[mensaje]"};
};

module.exports = {almacen, PREFIJO, esSimulado, describir};
