function userError(message) {
  const error = new Error(message);
  error.isUserError = true;
  return error;
}

module.exports = { userError };
