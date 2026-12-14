class AppError extends Error {
  // `data`: optional details the panel needs to explain the error (sent as `data` in the response)
  constructor(message, statusCode, data) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = true;
    if (data !== undefined) this.data = data;

    Error.captureStackTrace(this, this.constructor);
  }
}

export default AppError;
