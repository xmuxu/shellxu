import assert from 'node:assert/strict';
import test from 'node:test';
import { sortComPorts } from '../src/renderer/serialPorts';

test('串口候选按 COM 数字升序，最小端口可作为默认项', () => {
  const ports = sortComPorts([
    { path: 'COM10' },
    { path: 'COM3' },
    { path: 'com2' },
    { path: 'COM2' },
    { path: 'LPT1' },
  ]);
  assert.deepEqual(
    ports.map((port) => port.path),
    ['COM2', 'COM3', 'COM10'],
  );
});
