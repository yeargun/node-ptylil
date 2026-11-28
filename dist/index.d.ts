declare class EventEmitter2 {
  listeners: Listener[];
  add(p0: any): Disposable;
  fire(p0: any): void;
}
declare class Listener {
  fn: any;
  live: boolean;
  constructor(p0: any);
}
export declare class Disposable {
  fn: () => void;
  disposed: boolean;
  constructor(p0: () => void);
  dispose(): void;
}
export declare class UnixTerminal {
  pid: number;
  cols: number;
  rows: number;
  process: string;
  ptsName: string;
  handleFlowControl: boolean;
  onData: any;
  onExit: any;
  _file: string;
  _flowControlPause: string;
  _flowControlResume: string;
  _encoding: any;
  _child: any;
  _control: any;
  _onData: EventEmitter2;
  _onExit: EventEmitter2;
  _controlText: string;
  _closed: boolean;
  _exited: boolean;
  _outputEnded: boolean;
  _emittedExit: boolean;
  _exitCode: number;
  _exitSignal: number;
  _timer: any;
  constructor(p0: any, p1: any, p2: any);
  _onControl(p0: string): void;
  _destroyStreams(): void;
  _maybeExit(): void;
  write(p0: any): void;
  resize(p0: any, p1: any, p2?: any): void;
  clear(): void;
  setParentWindow(p0: any): boolean;
  kill(p0?: any): void;
  pause(): void;
  resume(): void;
  destroy(): void;
  on(p0: string, p1: any): void;
  addListener(p0: string, p1: any): void;
}
export declare function UnixTerminal(p0: any, p1: any, p2: any): UnixTerminal;
export declare function Disposable(p0: () => void): Disposable;
export declare function spawn(p0: any, p1: any, p2: any): UnixTerminal;
export declare function fork(p0: any, p1: any, p2: any): UnixTerminal;
export declare function createTerminal(p0: any, p1: any, p2: any): UnixTerminal;
export declare function open(p0: any): any;
export declare const native: any;
