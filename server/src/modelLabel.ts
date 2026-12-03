/** Presentation only; never rewrite the actual model route. */
export function modelLabel(route: string): string {
  return route.replace(new RegExp('(?:tiller-proxy::)?(?:bedrock/)?(?:us[.])?openai[.]gpt-6-astra', 'g'), 'GPT-6 Astra')
    .replace(new RegExp('(?:tiller-proxy::)?(?:bedrock/)?(?:us[.])?anthropic[.]claude-(opus|sonnet)-([0-9.]+)', 'g'), (_, family, version) => `${family === 'opus' ? 'Opus' : 'Sonnet'} ${version}`);
}
