/**
 * A backend found its storage location replaced or shared, so writing there could
 * reach a place it does not own, or the location is full. Unlike an ordinary storage failure, the caller
 * should still shorten the result and say that the full text was not stored.
 */
export class SpillRefusedError extends Error {
  override name = 'SpillRefusedError'
}
