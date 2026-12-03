/** Sequential by design: reserve gateway capacity for ordinary chat. */
export async function checkAllModels<T, R>(
  models: readonly T[], probe: (model: T) => Promise<R>,
  stopped: () => boolean, report: (model: T, result: R) => void,
): Promise<void> {
  for (const model of models) {
    if (stopped()) break;
    const result = await probe(model);
    report(model, result);
  }
}
