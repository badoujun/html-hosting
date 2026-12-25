export type ErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SLUG'
  | 'INVALID_PATH'
  | 'INVALID_ENTRY'
  | 'ENTRY_NOT_FOUND'
  | 'EMPTY_VERSION'
  | 'INVALID_ARCHIVE'
  | 'TOO_MANY_FILES'
  | 'FILE_TOO_LARGE'
  | 'VERSION_TOO_LARGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'SITE_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'INTERNAL';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_SLUG: 400,
  INVALID_PATH: 400,
  INVALID_ENTRY: 400,
  ENTRY_NOT_FOUND: 400,
  EMPTY_VERSION: 400,
  INVALID_ARCHIVE: 400,
  TOO_MANY_FILES: 413,
  FILE_TOO_LARGE: 413,
  VERSION_TOO_LARGE: 413,
  PAYLOAD_TOO_LARGE: 413,
  SITE_NOT_FOUND: 404,
  VERSION_NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function toAppError(error: unknown): AppError {
  if (isAppError(error)) return error;
  return new AppError('INTERNAL', 'internal server error');
}

export function errorBody(error: AppError): { error: { code: ErrorCode; message: string } } {
  return { error: { code: error.code, message: error.message } };
}
