function loadVkConfig(env = process.env) {
  const names = [
    "VK_GROUP_TOKEN",
    "VK_GROUP_ID",
    "VK_CALLBACK_SECRET",
    "VK_CONFIRMATION_TOKEN"
  ];
  const configured = names.some(name => Boolean(env[name]));
  if (!configured) return null;

  const missing = names.filter(name => !env[name]);
  if (missing.length) {
    throw new Error(`VK integration is missing environment variables: ${missing.join(", ")}.`);
  }

  const groupId = Number(env.VK_GROUP_ID);
  if (!Number.isSafeInteger(groupId) || groupId < 1) {
    throw new Error("VK_GROUP_ID must be a positive integer.");
  }

  return {
    groupAccessToken: env.VK_GROUP_TOKEN,
    groupId,
    callbackSecret: env.VK_CALLBACK_SECRET,
    confirmationToken: env.VK_CONFIRMATION_TOKEN
  };
}

function secretMatches(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length &&
    require("crypto").timingSafeEqual(actualBuffer, expectedBuffer);
}

module.exports = { loadVkConfig, secretMatches };
