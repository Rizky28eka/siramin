import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';

export const FIRMWARE = resolve(process.cwd(), '..', 'firmware');
export const SIM_BIN = join(FIRMWARE, '.pio', 'sim_node');
const ARDUINO_JSON = join(FIRMWARE, '.pio', 'libdeps', 'native', 'ArduinoJson', 'src');

// Builds the simulator from the same sources the device libraries use. Returns false when the
// toolchain or ArduinoJson (installed by `pio test -e native`) is not available here.
export function buildSimulator(): boolean {
  if (!existsSync(ARDUINO_JSON)) return false;
  try {
    execFileSync('g++', [
      '-std=c++17', '-Wall', '-Wextra', '-Werror=return-type',
      `-I${join(FIRMWARE, 'lib', 'irrigation_core')}`, `-I${ARDUINO_JSON}`,
      join(FIRMWARE, 'sim', 'node_sim.cpp'),
      ...['command_codec', 'filters', 'pump_controller', 'pump_supervisor', 'reading_journal', 'reading_payload', 'reading_ring', 'ota_policy']
        .map((n) => join(FIRMWARE, 'lib', 'irrigation_core', `${n}.cpp`)),
      '-o', SIM_BIN,
    ], { stdio: 'pipe' });
    return existsSync(SIM_BIN);
  } catch {
    return false;
  }
}

export interface NodeInput {
  t: number; // ms since boot
  unix: number; // seconds; 0 while the clock is not synchronised
  reboot: boolean;
  link: boolean;
  moisture: number | null;
  flowPulses: number;
  tankEmpty: boolean;
  cmd: string | null;
}

export interface Published {
  topic: 'reading' | 'ack' | 'event';
  payload: string;
}

export interface NodeOutput {
  pump: boolean;
  fault: string;
  armed: boolean;
  ring: number;
  lost: number;
  published: Published[];
}

// One running simulator process. Each step() sends one input line and reads one answer line.
export class NodeProcess {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiter: ((l: string) => void) | null = null;

  constructor() {
    this.proc = spawn(SIM_BIN, [], { stdio: 'pipe' });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w(line);
      } else {
        this.lines.push(line);
      }
    });
  }

  step(input: NodeInput): Promise<NodeOutput> {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('simulator did not answer')), 5000);
      this.waiter = (line) => {
        clearTimeout(timer);
        const out = JSON.parse(line) as NodeOutput & { error?: string };
        if (out.error) rej(new Error(out.error));
        else res(out);
      };
      this.proc.stdin.write(`${JSON.stringify(input)}\n`);
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}
