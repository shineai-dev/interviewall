import { expect, type Page } from "@playwright/test";

interface MediaCaptureProbe {
  bytes: number;
  recordings: number;
}

interface ProbeWindow extends Window {
  __interviewallMediaCaptureProbe?: MediaCaptureProbe;
  __interviewallMediaCaptureProbeInstalled?: boolean;
}

interface InstrumentedMediaRecorderPrototype {
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void;
  start(timeslice?: number): void;
}

export async function installMediaCaptureProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probeWindow = window as ProbeWindow;
    if (probeWindow.__interviewallMediaCaptureProbeInstalled) {
      return;
    }

    const probe: MediaCaptureProbe = { bytes: 0, recordings: 0 };
    probeWindow.__interviewallMediaCaptureProbe = probe;
    probeWindow.__interviewallMediaCaptureProbeInstalled = true;

    const prototype =
      MediaRecorder.prototype as unknown as InstrumentedMediaRecorderPrototype;
    const originalStart = prototype.start;
    const originalAddEventListener = prototype.addEventListener;

    prototype.start = function (timeslice?: number) {
      probe.bytes = 0;
      probe.recordings += 1;
      if (timeslice === undefined) {
        originalStart.call(this);
      } else {
        originalStart.call(this, timeslice);
      }
    };

    prototype.addEventListener = function (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) {
      if (type !== "dataavailable" || listener === null) {
        originalAddEventListener.call(this, type, listener, options);
        return;
      }

      originalAddEventListener.call(
        this,
        type,
        (event: Event) => {
          if (event instanceof BlobEvent && event.data.size > 0) {
            probe.bytes += event.data.size;
          }
          if (typeof listener === "function") {
            listener.call(this, event);
          } else {
            listener.handleEvent(event);
          }
        },
        options
      );
    };
  });
}

export async function waitForCapturedMedia(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as ProbeWindow).__interviewallMediaCaptureProbe?.bytes ?? 0
      ),
      { timeout: 15_000 }
    )
    .toBeGreaterThan(0);
}
