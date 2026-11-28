/**
 * @itslil/node-pty: the node-pty API (1.2.0-beta), reimplemented in LilScript.
 * Shapes follow node-pty's typings/node-pty.d.ts (MIT, see NOTICE.md).
 */
declare module '@itslil/node-pty' {
  /** Forks a process as a pseudoterminal. */
  export function spawn(file: string, args: string[] | string, options: IPtyForkOptions | IWindowsPtyForkOptions): IPty;

  /** Same as spawn; kept for older callers. */
  export function fork(file: string, args: string[] | string, options: IPtyForkOptions | IWindowsPtyForkOptions): IPty;
  export function createTerminal(file: string, args: string[] | string, options: IPtyForkOptions | IWindowsPtyForkOptions): IPty;

  /** Not supported by this implementation: always throws. */
  export function open(options: IPtyOpenOptions): IPty;

  /** node-pty's native addon; there is none here (the helper is a separate executable). */
  export const native: null;

  export interface IBasePtyForkOptions {
    /** Terminal name, set as TERM in the child (default `env.TERM`, else "xterm"). */
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    env?: { [key: string]: string | undefined };
    /** Encoding of onData strings (default utf8); `null` delivers Buffers. */
    encoding?: string | null;
    /** Intercept flowControlPause/flowControlResume in write() to pause/resume output. */
    handleFlowControl?: boolean;
    /** Default XOFF "\x13". */
    flowControlPause?: string;
    /** Default XON "\x11". */
    flowControlResume?: string;
  }

  export interface IPtyForkOptions extends IBasePtyForkOptions {
    uid?: number;
    gid?: number;
  }

  export interface IWindowsPtyForkOptions extends IBasePtyForkOptions {
    useConpty?: boolean;
    useConptyDll?: boolean;
    conptyInheritCursor?: boolean;
  }

  export interface IPtyOpenOptions {
    cols?: number;
    rows?: number;
    encoding?: string | null;
  }

  export interface IPty {
    /** The process ID of the outer process (the shell). */
    readonly pid: number;
    readonly cols: number;
    readonly rows: number;
    /** The title of the active process: the foreground process group's leader. */
    readonly process: string;
    handleFlowControl: boolean;

    readonly onData: IEvent<string>;
    readonly onExit: IEvent<{ exitCode: number; signal?: number }>;

    resize(columns: number, rows: number, pixelSize?: { width: number; height: number }): void;
    /** Clears the pty's internal representation of its buffer (a no-op on unix). */
    clear(): void;
    write(data: string | Buffer): void;
    /** Kills the process (default SIGHUP). */
    kill(signal?: string): void;
    /** Pauses output: no more onData until resume(). */
    pause(): void;
    resume(): void;
  }

  export interface IDisposable {
    dispose(): void;
  }

  export interface IEvent<T> {
    (listener: (e: T) => any): IDisposable;
  }
}
