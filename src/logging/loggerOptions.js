import { serializeRequestForLog } from './requestSerializer.js';

// Plain JSON logs everywhere except local development in a real terminal.
// pino-pretty is slow and breaks log aggregation, so it is never used when
// NODE_ENV=production or when stdout is a pipe (e.g. Render, Docker).
export function buildLoggerOptions({
  env = process.env.NODE_ENV,
  isTTY = process.stdout.isTTY,
} = {}) {
  const options = { serializers: { req: serializeRequestForLog, err: serializeErrorForLog, res: serializeResponseForLog } };
  if (env !== 'production' && isTTY === true) {
    options.transport = { target: 'pino-pretty', options: { colorize: true } };
  }
  return options;
}


const ERROR_NAMES=new Set(['Error','TypeError','RangeError','AbortError','TimeoutError','SyntaxError','MongoServerError','FastifyError']);
const ERROR_CODES=new Set(['ABORT_ERR','ETIMEDOUT','ECONNRESET','ECONNREFUSED','ENOTFOUND','EPIPE','FST_ERR_VALIDATION','FST_ERR_CTP_BODY_TOO_LARGE','FLOW_OWNER_CHANGED','OUTCOME_UNKNOWN','REQUEST_PENDING','GATEWAY_UNAVAILABLE','PROVIDER_FAILED']);
export function serializeErrorForLog(value){
 const name=typeof value?.name==='string'&&ERROR_NAMES.has(value.name)?value.name:'Error';
 const code=typeof value?.code==='string'&&ERROR_CODES.has(value.code)?value.code:'UNCLASSIFIED';
 return {name,code};
}
export function serializeResponseForLog(value){
 const statusCode=value?.statusCode;
 return {statusCode:Number.isInteger(statusCode)&&statusCode>=100&&statusCode<=599?statusCode:0};
}

