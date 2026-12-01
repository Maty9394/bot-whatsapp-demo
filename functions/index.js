const {onRequest} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");

const VERIFY = defineSecret("WA_VERIFY_TOKEN");
const TOKEN = defineSecret("WA_TOKEN");
const PHONE_ID = "1494901333701926";

exports.whatsapp = onRequest({secrets: [VERIFY, TOKEN]}, async (req, res) => {
  logger.info("Request", {method: req.method});

  if (req.method === "GET") {
    if (req.query["hub.verify_token"] === VERIFY.value()) {
      return res.status(200).send(req.query["hub.challenge"]);
    }
    return res.sendStatus(403);
  }

  logger.info("Body", {body: JSON.stringify(req.body)});

  const msg = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (msg?.type === "text") {
    const to = msg.from.replace(/^549/, "54");
    const r = await fetch(
        `https://graph.facebook.com/v25.0/${PHONE_ID}/messages`, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${TOKEN.value()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            to: to,
            text: {body: "¡Hola! Recibí: " + msg.text.body},
          }),
        });
    logger.info("Respuesta de Meta", {
      status: r.status,
      body: await r.text(),
    });
  }
  res.sendStatus(200);
});
