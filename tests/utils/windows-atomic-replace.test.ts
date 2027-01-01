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
import { moveFileReplaceWriteThroughWith, type WindowsMoveFileApi } from '@myco/utils/windows-atomic-replace.js';

describe('Windows atomic replacement contract', () => {

  test('names a file something else holds open as busy, so the writer tries again', () => {
    const heldOpen: WindowsMoveFileApi = { moveFileEx: () => 0, getLastError: () => 32 };
    expect(() => moveFileReplaceWriteThroughWith(heldOpen, 'C:\\tmp', 'C:\\target')).toThrow(expect.objectContaining({ code: 'EBUSY' }));
  });

  test('rejects embedded NULs before calling the native API', () => {
    let called = false;
    const api: WindowsMoveFileApi = {
      moveFileEx: () => {
        called = true;
        return 1;
      },
      getLastError: () => 0,
    };

    expect(() => moveFileReplaceWriteThroughWith(api, 'C:\\tmp\0shadow', 'C:\\target'))
      .toThrow(/NUL/);
    expect(called).toBe(false);
  });
});
