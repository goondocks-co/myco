import { maskSecretLabels } from './secret-labels.js';
import { maskSecretShapes } from './secret-shapes.js';

/** Access-key and password shapes are replaced before stored text is displayed or logged. */
export function redactSecrets(input: string, exact: readonly string[] = []): string {
  const replacement = '[REDACTED]';
  const shaped = maskSecretShapes(input, { exact, replacement, exactReplacement: '[redacted]', keepPrefix: true });
  return maskSecretLabels(shaped, replacement, { unquoted: 'word' });
}
