using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class DwellState {
    private const int DurationMs = 1200;
    public const int MaxSampleGapMs = 300;
    private const int ShowAfterMs = 180;

    private Point? anchor;
    private Point? clickedAt;
    private long startedAt;
    private long lastSampleAt;

    public void Cancel() { anchor = null; }

    public float Update(Point position, long now, int radius, out bool click) {
        click = false;

        if (clickedAt.HasValue) {
            if (Within(position, clickedAt.Value, radius * 2)) return -1;
            clickedAt = null;
        }

        if (!anchor.HasValue || now - lastSampleAt > MaxSampleGapMs || !Within(position, anchor.Value, radius)) {
            anchor = position;
            startedAt = now;
        }
        lastSampleAt = now;

        long elapsed = now - startedAt;
        if (elapsed >= DurationMs) {
            clickedAt = position;
            Cancel();
            click = true;
            return -1;
        }
        return elapsed < ShowAfterMs ? -1 : (float)elapsed / DurationMs;
    }

    public static bool Within(Point a, Point b, int radius) {
        long dx = (long)a.X - b.X;
        long dy = (long)a.Y - b.Y;
        return dx * dx + dy * dy <= (long)radius * radius;
    }
}

public static class HandNetCursor {
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] inputs, int size);

    [StructLayout(LayoutKind.Sequential)]
    private struct Input {
        public uint Type;
        public MouseInput Mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput {
        public int X;
        public int Y;
        public uint Data;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }

    private sealed class RingSample {
        public readonly Point Position;
        public readonly float Progress;
        public readonly long At;

        public RingSample(Point position, float progress, long at) {
            Position = position;
            Progress = progress;
            At = at;
        }
    }

    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static volatile RingSample ringSample;
    private static volatile bool ringAvailable;
    private static readonly object ControlLock = new object();
    private static bool pointerActive;

    private static void Click() {
        const uint leftDown = 0x0002;
        const uint leftUp = 0x0004;
        var down = new Input { Mouse = new MouseInput { Flags = leftDown } };
        var up = new Input { Mouse = new MouseInput { Flags = leftUp } };
        int size = Marshal.SizeOf(typeof(Input));
        if (SendInput(2, new[] { down, up }, size) == 1) SendInput(1, new[] { up }, size);
    }

    public static void Run() {
        SetProcessDPIAware();
        var overlayStarted = new ManualResetEventSlim();
        var overlay = new Thread(() => {
            try {
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException, true);
                using (var ring = new ProgressRing())
                using (var timer = new System.Windows.Forms.Timer { Interval = 16 }) {
                    ringAvailable = ring.Handle != IntPtr.Zero;
                    overlayStarted.Set();
                    timer.Tick += (sender, args) => ring.UpdateSample(ringSample);
                    timer.Start();
                    Application.Run();
                }
            } catch (Exception error) {
                Console.Error.WriteLine("HandNet dwell ring unavailable: " + error.Message);
            } finally {
                ringAvailable = false;
                overlayStarted.Set();
            }
        });
        overlay.IsBackground = true;
        overlay.SetApartmentState(ApartmentState.STA);
        overlay.Start();

        var dwell = new DwellState();
        Point? lastPosition = null;
        overlayStarted.Wait();
        Console.WriteLine(ringAvailable ? "ready" : "motion-only");

        var escapeMonitor = new Thread(() => {
            while (true) {
                lock (ControlLock) {
                    if (pointerActive && EscapeDown()) PauseForEscape();
                }
                Thread.Sleep(10);
            }
        });
        escapeMonitor.IsBackground = true;
        escapeMonitor.Start();

        string line;
        while ((line = Console.ReadLine()) != null) {
            lock (ControlLock) {
                Console.WriteLine(ProcessCommand(line, dwell, ref lastPosition));
            }
        }
    }

    private static bool EscapeDown() { return (GetAsyncKeyState(27) & 0x8000) != 0; }

    private static void PauseForEscape() {
        if (!pointerActive) return;
        pointerActive = false;
        ringSample = null;
        Console.WriteLine("escaped");
    }

    private static string ProcessCommand(string line, DwellState dwell, ref Point? lastPosition) {
        if (line == "arm" || line == "pause" || line == "cancel") {
            dwell.Cancel();
            ringSample = null;
            lastPosition = null;
            if (line == "pause") {
                pointerActive = false;
                return "stopped";
            }
            if (line == "cancel") return "moved";
            if (EscapeDown()) {
                PauseForEscape();
                return "paused";
            }
            pointerActive = true;
            return "armed";
        }

        if (EscapeDown()) PauseForEscape();
        if (!pointerActive) return "paused";

        string[] coordinates = line.Split(' ');
        double x;
        double y;
        if (coordinates.Length != 2 || !ParseCoordinate(coordinates[0], out x) || !ParseCoordinate(coordinates[1], out y)) {
            dwell.Cancel();
            ringSample = null;
            return "error";
        }

        int width = GetSystemMetrics(0);
        int height = GetSystemMetrics(1);
        var target = new Point((int)Math.Round(x * (width - 1)), (int)Math.Round(y * (height - 1)));
        int radius = Math.Max(12, (int)Math.Round(Math.Min(width, height) * 0.012));
        Point actual;
        if (lastPosition.HasValue && GetCursorPos(out actual) && !DwellState.Within(actual, lastPosition.Value, radius)) dwell.Cancel();

        if (!SetCursorPos(target.X, target.Y) || !GetCursorPos(out actual)) {
            dwell.Cancel();
            ringSample = null;
            lastPosition = null;
            return "error";
        }

        lastPosition = actual;
        long now = Clock.ElapsedMilliseconds;
        bool click;
        float progress = -1;
        if (ringAvailable) {
            progress = dwell.Update(actual, now, radius, out click);
            if (EscapeDown()) {
                PauseForEscape();
                return "paused";
            }
            if (click && ringAvailable) Click();
        }
        ringSample = progress < 0 ? null : new RingSample(actual, progress, now);
        return ringAvailable ? "moved" : "moved-no-ring";
    }

    private static bool ParseCoordinate(string text, out double value) {
        return Double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value) && value >= 0 && value <= 1;
    }

    private sealed class ProgressRing : Form {
        private const int Diameter = 42;
        private float progress;

        public ProgressRing() {
            AutoScaleMode = AutoScaleMode.None;
            StartPosition = FormStartPosition.Manual;
            FormBorderStyle = FormBorderStyle.None;
            ClientSize = new Size(Diameter, Diameter);
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = Color.Magenta;
            TransparencyKey = BackColor;
            DoubleBuffered = true;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams {
            get {
                var parameters = base.CreateParams;
                parameters.ExStyle |= 0x00000020 | 0x00000080 | 0x08000000; // Click through, tool window, no activation.
                return parameters;
            }
        }

        public void UpdateSample(RingSample sample) {
            if (sample == null || Clock.ElapsedMilliseconds - sample.At > DwellState.MaxSampleGapMs) {
                if (Visible) Hide();
                return;
            }

            Point position = sample.Position;
            var display = Screen.FromPoint(position).Bounds;
            int left = Math.Max(display.Left, Math.Min(position.X - Diameter / 2, display.Right - Diameter));
            int top = Math.Max(display.Top, Math.Min(position.Y - Diameter / 2, display.Bottom - Diameter));
            var location = new Point(left, top);
            if (Location != location) Location = location;
            if (!Visible) Show();
            if (progress == sample.Progress) return;
            progress = sample.Progress;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e) {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            var arc = new Rectangle(6, 6, Diameter - 12, Diameter - 12);
            using (var shadow = new Pen(Color.FromArgb(18, 29, 34), 6)) e.Graphics.DrawEllipse(shadow, arc);
            using (var fill = new Pen(Color.FromArgb(150, 242, 211), 3)) e.Graphics.DrawArc(fill, arc, -90, progress * 360);
        }
    }
}
