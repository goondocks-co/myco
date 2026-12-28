/*
 * Copyright 2026 Myco Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { describe, expect, test } from 'bun:test';

describe('Windows native CI contract', () => {

  test('helper scopes native filesystem and lifecycle proofs to the CI scratch directory', async () => {
    const {
      assertWindowsNativeContractScope,
    } = await import('../helpers/windows-native-contract.js');

    const runnerTemp = 'C:\\Runner Temp';
    const executable = `${runnerTemp}\\Myco Native Ω Contract.exe`;
    const scratch = `${runnerTemp}\\Myco Native Ω 123-1`;
    const label = 'Myco-CI-Native-123-1';

    expect(() => assertWindowsNativeContractScope({
      runnerTemp,
      executable,
      scratch,
      taskLabel: label,
    })).not.toThrow();
    expect(() => assertWindowsNativeContractScope({
      runnerTemp,
      executable: 'D:\\outside.exe',
      scratch,
      taskLabel: label,
    })).toThrow(/RUNNER_TEMP/);
    expect(() => assertWindowsNativeContractScope({
      runnerTemp,
      executable,
      scratch: runnerTemp,
      taskLabel: label,
    })).toThrow(/scratch/);
    expect(() => assertWindowsNativeContractScope({
      runnerTemp,
      executable,
      scratch,
      taskLabel: 'unscoped-task',
    })).toThrow(/task label/);

  });
});
