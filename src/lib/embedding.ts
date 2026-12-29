/**
 * Face embeddings are plain vectors of numbers produced on the phone by the
 * recognition model (128 values for sface_v1). Both the stored templates and
 * the live vector are L2-normalised, so cosine similarity is a dot product.
 *
 * These helpers are pure and have no dependencies, so they can be unit-tested
 * on their own.
 */
export const EMBEDDING_DIM = 128;

/** A real model output is small (roughly -2..2). Anything this big is corrupt. */
const MAX_ABS_VALUE = 1000;
/** A zero (or near-zero) vector carries no direction to compare. */
const MIN_NORM = 1e-4;

/** The vector was not a usable face embedding. Safe to show to the client. */
export class InvalidEmbeddingError extends Error {}

/**
 * Checks one embedding from a client and returns it L2-normalised.
 * The server always normalises again; it never trusts the client's maths.
 */
export function normaliseEmbedding(values: readonly number[]): Float32Array {
  if (values.length !== EMBEDDING_DIM) {
    throw new InvalidEmbeddingError(`A face embedding must have exactly ${EMBEDDING_DIM} numbers.`);
  }
  let sumSquares = 0;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_ABS_VALUE) {
      throw new InvalidEmbeddingError('Every face embedding value must be a finite number.');
    }
    sumSquares += value * value;
  }
  const norm = Math.sqrt(sumSquares);
  if (!(norm >= MIN_NORM)) throw new InvalidEmbeddingError('The face embedding is empty and cannot be compared.');

  const unit = new Float32Array(EMBEDDING_DIM);
  for (let index = 0; index < EMBEDDING_DIM; index++) unit[index] = values[index]! / norm;
  return unit;
}

/** Cosine similarity of two normalised embeddings. 1 = same direction. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let index = 0; index < EMBEDDING_DIM; index++) dot += a[index]! * b[index]!;
  return dot;
}

/** The embedding as little-endian float32 bytes, ready to be encrypted. */
export function embeddingToBuffer(vector: Float32Array): Buffer {
  const bytes = Buffer.alloc(vector.length * 4);
  for (let index = 0; index < vector.length; index++) bytes.writeFloatLE(vector[index]!, index * 4);
  return bytes;
}

/** The reverse of embeddingToBuffer. Throws when the size is not what we expect. */
export function bufferToEmbedding(buffer: Buffer, expectedDim: number = EMBEDDING_DIM): Float32Array {
  if (buffer.length !== expectedDim * 4) throw new InvalidEmbeddingError('Stored face template has an unexpected size.');
  const vector = new Float32Array(expectedDim);
  for (let index = 0; index < expectedDim; index++) vector[index] = buffer.readFloatLE(index * 4);
  return vector;
}
