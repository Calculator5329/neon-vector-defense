import type { RunUploadBundle } from '../game/runTelemetry';

/**
 * One Gauntlet Protocol run's finished leg replays, uploaded in leg order, one at a
 * time. GameScreen keeps one per run and makes a new one on RESTART PROTOCOL, so an
 * upload the old run scheduled finishes, or stops, on the old run's own queue and
 * promise and never touches the new run's.
 */
export class LegReplayChain {
  /** Leg replays not yet uploaded, oldest first. */
  readonly queue: RunUploadBundle[] = [];
  private posts: Promise<boolean> = Promise.resolve(true);
  private readonly upload: (bundle: RunUploadBundle) => Promise<{ ok: boolean }>;

  constructor(upload: (bundle: RunUploadBundle) => Promise<{ ok: boolean }>) {
    this.upload = upload;
  }

  /** Upload what is queued, after any upload already under way. True once the queue
   *  is empty; false when an upload failed, which leaves that leg and the rest queued. */
  post(): Promise<boolean> {
    this.posts = this.posts.then(async () => {
      while (this.queue.length > 0) {
        // A throw (the SDK did not load) is a failed upload too, or it would end the chain.
        try {
          if (!(await this.upload(this.queue[0])).ok) return false;
        } catch {
          return false;
        }
        this.queue.shift();
      }
      return true;
    });
    return this.posts;
  }

  /** Forget every queued leg (the player chose to keep the run on this device). */
  drop(): void {
    this.queue.length = 0;
  }
}
