using System;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("币价速览")]
[assembly: AssemblyProduct("币价速览")]
[assembly: AssemblyVersion("1.6.0.0")]

internal static class Program
{
    internal static readonly string DataDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SpotTickerWidget");

    [STAThread]
    private static void Main()
    {
        AppDomain.CurrentDomain.AssemblyResolve += ResolveEmbeddedAssembly;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        RunWidget();
    }

    // Register the embedded assembly resolver before JIT-compiling any WebView2 code.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void RunWidget()
    {
        Application.Run(new TickerWindow());
    }

    private static Assembly ResolveEmbeddedAssembly(object sender, ResolveEventArgs args)
    {
        string name = new AssemblyName(args.Name).Name;
        if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms")
            return null;
        return Assembly.Load(ReadResource(name + ".dll"));
    }

    internal static byte[] ReadResource(string name)
    {
        using (Stream resource = typeof(Program).Assembly.GetManifestResourceStream(name))
        using (var buffer = new MemoryStream())
        {
            resource.CopyTo(buffer);
            return buffer.ToArray();
        }
    }

    internal static string PrepareLoader()
    {
        byte[] loader = ReadResource("WebView2Loader.dll");
        string version;
        using (var sha = SHA256.Create())
            version = BitConverter.ToString(sha.ComputeHash(loader)).Replace("-", "");

        string directory = Path.Combine(DataDirectory, "loader", version);
        Directory.CreateDirectory(directory);
        string path = Path.Combine(directory, "WebView2Loader.dll");
        if (File.Exists(path) && File.ReadAllBytes(path).SequenceEqual(loader))
            return directory;

        string staged = Path.Combine(directory, Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllBytes(staged, loader);
            if (File.Exists(path))
                File.Replace(staged, path, null);
            else
                File.Move(staged, path);
        }
        catch (IOException)
        {
            if (!File.Exists(path) || !File.ReadAllBytes(path).SequenceEqual(loader))
                throw;
        }
        finally
        {
            File.Delete(staged);
        }
        return directory;
    }
}

internal sealed class TickerWindow : Form
{
    private const string Origin = "https://spot-ticker.invalid";
    private const string Page = Origin + "/index.html";
    private const string Policy = "default-src 'self'; object-src 'none'; base-uri 'none'; "
        + "connect-src https://data-api.binance.vision wss://data-stream.binance.vision "
        + "https://www.binance.com wss://fstream.binance.com "
        + "https://www.binance.info wss://fstream.binance.info "
        + "https://generativelanguage.googleapis.com";
    private static readonly Color Background = Color.FromArgb(247, 246, 242);
    private readonly WebView2 view;
    private readonly Label loading;
    private readonly CodexBridge codex;

    internal TickerWindow()
    {
        codex = new CodexBridge(PostCodexMessage);
        Text = "币价速览";
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Background;
        ForeColor = Color.FromArgb(33, 31, 27);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(460, 435);
        MaximizeBox = false;
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Background, Visible = false };
        loading = new Label
        {
            Text = "正在启动币价速览…",
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Microsoft YaHei UI", 11),
            Padding = new Padding(16)
        };
        Controls.Add(view);
        Controls.Add(loading);
    }

    private void PostCodexMessage(string json)
    {
        if (IsDisposed || Disposing || !IsHandleCreated) return;
        try
        {
            BeginInvoke(new Action(() =>
            {
                if (!IsDisposed && view.CoreWebView2 != null)
                    view.CoreWebView2.PostWebMessageAsJson(json);
            }));
        }
        catch (InvalidOperationException) { }
    }

    protected override void OnFormClosed(FormClosedEventArgs args)
    {
        codex.Dispose();
        base.OnFormClosed(args);
    }

    protected override void OnHandleCreated(EventArgs args)
    {
        base.OnHandleCreated(args);
        int dark = 0;
        DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
        int caption = ColorTranslator.ToWin32(Background);
        DwmSetWindowAttribute(Handle, 35, ref caption, sizeof(int));
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr handle, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr handle);

    protected override async void OnShown(EventArgs args)
    {
        base.OnShown(args);
        try
        {
            // The window can open on a monitor with a different DPI from the primary display.
            float scale = Math.Max(96u, GetDpiForWindow(Handle)) / 96F;
            Rectangle workArea = Screen.FromHandle(Handle).WorkingArea;
            MinimumSize = Size.Round(new SizeF(362 * scale, 356 * scale));
            ClientSize = Size.Round(new SizeF(460 * scale, 435 * scale));
            Location = new Point(workArea.Left + (workArea.Width - Width) / 2,
                workArea.Top + (workArea.Height - Height) / 2);
            CoreWebView2Environment.SetLoaderDllFolderPath(Program.PrepareLoader());
            var environment = await CoreWebView2Environment.CreateAsync(
                null, Path.Combine(Program.DataDirectory, "profile"));
            if (IsDisposed) return;
            await view.EnsureCoreWebView2Async(environment);
            if (IsDisposed) return;

            var browser = view.CoreWebView2;
            browser.Settings.AreDefaultContextMenusEnabled = false;
            browser.Settings.AreBrowserAcceleratorKeysEnabled = false;
            browser.Settings.AreDevToolsEnabled = false;
            browser.Settings.AreHostObjectsAllowed = false;
            browser.Settings.IsStatusBarEnabled = false;
            browser.Settings.IsZoomControlEnabled = false;
            browser.Settings.IsSwipeNavigationEnabled = false;
            browser.NavigationStarting += (sender, e) => e.Cancel = e.Uri != Page;
            browser.NewWindowRequested += (sender, e) => e.Handled = true;
            browser.WebMessageReceived += (sender, e) =>
            {
                if (e.Source == Page)
                {
                    if (e.WebMessageAsJson == "\"pin\"") TopMost = true;
                    if (e.WebMessageAsJson == "\"unpin\"") TopMost = false;
                    if (e.WebMessageAsJson.StartsWith("{", StringComparison.Ordinal))
                        codex.Handle(e.WebMessageAsJson);
                }
            };

            // Serve the embedded assets at an isolated origin so localStorage works without a server.
            browser.AddWebResourceRequestedFilter(
                Origin + "/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            browser.WebResourceRequested += (sender, e) =>
            {
                string path = new Uri(e.Request.Uri).AbsolutePath;
                e.Response = ServeAsset(environment, path);
            };
            browser.NavigationCompleted += (sender, e) =>
            {
                if (!e.IsSuccess)
                {
                    loading.Text = "界面加载失败，请关闭窗口后重试。";
                    return;
                }
                view.Show();
                loading.Hide();
            };
            browser.Navigate(Page);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (!IsDisposed)
                loading.Text = "此电脑缺少 Microsoft Edge WebView2 运行时。\n安装运行时后，请重新打开币价速览。";
        }
        catch (Exception ex)
        {
            if (!IsDisposed)
                loading.Text = "币价速览启动失败，请重新打开。\n错误代码 " + ex.HResult.ToString("X8");
        }
    }

    private static CoreWebView2WebResourceResponse ServeAsset(CoreWebView2Environment environment, string path)
    {
        string resource;
        string mime;
        switch (path)
        {
            case "/index.html": resource = "index.html"; mime = "text/html"; break;
            case "/style.css": resource = "style.css"; mime = "text/css"; break;
            case "/desktop.css": resource = "desktop.css"; mime = "text/css"; break;
            case "/ticker.js": resource = "ticker.js"; mime = "text/javascript"; break;
            case "/desktop.js": resource = "desktop.js"; mime = "text/javascript"; break;
            case "/ai.js": resource = "ai.js"; mime = "text/javascript"; break;
            case "/advisor.js": resource = "advisor.js"; mime = "text/javascript"; break;
            case "/advisor.css": resource = "advisor.css"; mime = "text/css"; break;
            case "/chart.js": resource = "chart.js"; mime = "text/javascript"; break;
            case "/app-icon.png": resource = "app-icon.png"; mime = "image/png"; break;
            default: return environment.CreateWebResourceResponse(null, 404, "Not Found", "");
        }
        Stream content = new MemoryStream(Program.ReadResource(resource), false);
        string contentType = mime.StartsWith("text/", StringComparison.Ordinal) ? mime + "; charset=utf-8" : mime;
        return environment.CreateWebResourceResponse(content, 200, "OK",
            "Content-Type: " + contentType + "\r\n"
            + "Content-Security-Policy: " + Policy + "\r\n"
            + "X-Content-Type-Options: nosniff\r\nCache-Control: no-store");
    }
}
