// Skyfall Windows setup installer.
// Compiled into Skyfall-Setup-<version>.exe with the complete offline payload
// zip embedded as the managed resource "Skyfall.Payload.zip". The installer
// stages into a sibling temp directory, verifies payload hygiene, swaps
// atomically with rollback, creates Desktop + Start Menu shortcuts and never
// touches %LOCALAPPDATA%\Skyfall or %APPDATA%\skyfall user data.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Skyfall.Setup
{
    internal static class Loc
    {
        public static bool Turkish;

        public static string T(string tr, string en)
        {
            return Turkish ? tr : en;
        }
    }

    internal sealed class SetupException : Exception
    {
        public SetupException(string message) : base(message) { }
    }

    internal sealed class InstallerOptions
    {
        public string InstallDir;
        public string StartMenuDir;
        public string DesktopDir;
        public string LogPath;
        public bool NoShortcuts;
        public bool NoLaunch;
        public bool Quiet;

        public static InstallerOptions Parse(string[] args)
        {
            InstallerOptions options = new InstallerOptions();
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i] ?? "";
                if (arg == "--quiet" || arg == "--silent" || arg == "/S" || arg == "/s")
                {
                    options.Quiet = true;
                }
                else if (arg == "--no-shortcuts")
                {
                    options.NoShortcuts = true;
                }
                else if (arg == "--no-launch")
                {
                    options.NoLaunch = true;
                }
                else if (arg == "--dir" || arg == "--start-menu" || arg == "--desktop" || arg == "--log")
                {
                    string value = i + 1 < args.Length ? args[++i] : "";
                    if (value.Length == 0)
                    {
                        throw new SetupException(Loc.T(arg + " bir değer gerektirir.", arg + " requires a value."));
                    }
                    Assign(options, arg, value);
                }
                else if (arg.StartsWith("--dir=", StringComparison.Ordinal) ||
                         arg.StartsWith("--start-menu=", StringComparison.Ordinal) ||
                         arg.StartsWith("--desktop=", StringComparison.Ordinal) ||
                         arg.StartsWith("--log=", StringComparison.Ordinal))
                {
                    int eq = arg.IndexOf('=');
                    string key = arg.Substring(0, eq);
                    string value = arg.Substring(eq + 1);
                    if (value.Length == 0)
                    {
                        throw new SetupException(Loc.T(key + " bir değer gerektirir.", key + " requires a value."));
                    }
                    Assign(options, key, value);
                }
                else
                {
                    throw new SetupException(Loc.T("Bilinmeyen kurulum parametresi: ", "Unknown setup argument: ") + arg);
                }
            }
            if (string.IsNullOrEmpty(options.InstallDir))
            {
                options.InstallDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    "Skyfall");
            }
            if (string.IsNullOrEmpty(options.StartMenuDir))
            {
                string startMenu = Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms);
                if (string.IsNullOrEmpty(startMenu))
                {
                    startMenu = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                        @"Microsoft\Windows\Start Menu\Programs");
                }
                options.StartMenuDir = startMenu;
            }
            if (string.IsNullOrEmpty(options.DesktopDir))
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory);
                if (string.IsNullOrEmpty(desktop))
                {
                    string publicDir = Environment.GetEnvironmentVariable("PUBLIC");
                    if (string.IsNullOrEmpty(publicDir))
                    {
                        publicDir = Path.GetFullPath(Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), ".."));
                    }
                    desktop = Path.Combine(publicDir, "Desktop");
                }
                options.DesktopDir = desktop;
            }
            return options;
        }

        private static void Assign(InstallerOptions options, string key, string value)
        {
            if (key == "--dir") options.InstallDir = value;
            else if (key == "--start-menu") options.StartMenuDir = value;
            else if (key == "--desktop") options.DesktopDir = value;
            else if (key == "--log") options.LogPath = value;
        }
    }

    internal static class PayloadInstaller
    {
        private const string PayloadResourceName = "Skyfall.Payload.zip";
        private static readonly string[] RequiredStagedFiles = new string[]
        {
            "Skyfall.exe",
            "skyfall.ico",
            @"resources\app\package.json",
            @"resources\app\dist\desktop\main.js",
            @"resources\app\native\Skyfall.Helper\bin\Release\net10.0-windows\Skyfall.Helper.exe"
        };

        public static string Version
        {
            get
            {
                object[] attrs = Assembly.GetExecutingAssembly().GetCustomAttributes(
                    typeof(AssemblyInformationalVersionAttribute), false);
                if (attrs.Length > 0)
                {
                    return ((AssemblyInformationalVersionAttribute)attrs[0]).InformationalVersion;
                }
                return Assembly.GetExecutingAssembly().GetName().Version.ToString();
            }
        }

        public static void Install(InstallerOptions options, Action<int, string> progress)
        {
            string installDir = Path.GetFullPath(options.InstallDir).TrimEnd('\\', '/');
            ValidateInstallDir(installDir);
            EnsureNotRunning(installDir);
            string parent = Path.GetDirectoryName(installDir);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);

            string stamp = Guid.NewGuid().ToString("N");
            string stagingDir = installDir + ".staging-" + stamp;
            string backupDir = installDir + ".backup-" + stamp;
            bool swapped = false;
            try
            {
                progress(0, Loc.T("Dosyalar çıkarılıyor...", "Extracting files..."));
                Directory.CreateDirectory(stagingDir);
                ExtractPayload(stagingDir, progress);

                progress(91, Loc.T("Kurulum doğrulanıyor...", "Verifying installation..."));
                VerifyStaged(stagingDir);
                EnsureNotRunning(installDir);

                progress(95, Loc.T("Dosyalar yerleştiriliyor...", "Installing files..."));
                if (Directory.Exists(installDir)) Directory.Move(installDir, backupDir);
                Directory.Move(stagingDir, installDir);
                swapped = true;

                if (!options.NoShortcuts)
                {
                    CreateShortcuts(installDir, options);
                }
                VerifyFinal(installDir, options);

                if (Directory.Exists(backupDir))
                {
                    try { Directory.Delete(backupDir, true); } catch { }
                }
                progress(99, Loc.T("Kurulum tamamlandı.", "Installation complete."));
                Log(options, "SKYFALL_SETUP_APP_OK version=" + Version +
                    " exe=" + Path.Combine(installDir, "Skyfall.exe") +
                    " shortcuts=" + (options.NoShortcuts ? "skipped" : "created") +
                    " userDataUntouched=true");
                if (!options.NoLaunch)
                {
                    try
                    {
                        ProcessStartInfo start = new ProcessStartInfo();
                        start.FileName = Path.Combine(installDir, "Skyfall.exe");
                        start.WorkingDirectory = installDir;
                        start.UseShellExecute = true;
                        Process.Start(start);
                    }
                    catch (Exception ex)
                    {
                        Log(options, "SKYFALL_SETUP_APP_WARN launch_failed=" + OneLine(ex.Message));
                    }
                }
            }
            catch
            {
                if (swapped && Directory.Exists(installDir))
                {
                    try { Directory.Delete(installDir, true); } catch { }
                }
                if (Directory.Exists(backupDir) && !Directory.Exists(installDir))
                {
                    try { Directory.Move(backupDir, installDir); } catch { }
                }
                throw;
            }
            finally
            {
                if (Directory.Exists(stagingDir))
                {
                    try { Directory.Delete(stagingDir, true); } catch { }
                }
            }
        }

        public static void Log(InstallerOptions options, string line)
        {
            if (options == null || string.IsNullOrEmpty(options.LogPath)) return;
            try
            {
                string parent = Path.GetDirectoryName(Path.GetFullPath(options.LogPath));
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                File.AppendAllText(options.LogPath, line + "\r\n", Encoding.UTF8);
            }
            catch
            {
                // Logging is best effort and must never break setup.
            }
        }

        public static string OneLine(string text)
        {
            if (text == null) return "";
            string clean = text.Replace("\r", " ").Replace("\n", " ").Trim();
            return clean.Length > 400 ? clean.Substring(0, 400) : clean;
        }

        private static void ValidateInstallDir(string full)
        {
            if (full.Length < 4) throw new SetupException(Loc.T("Kurulum klasörü geçersiz.", "Invalid install directory."));
            string leaf = Path.GetFileName(full);
            if (!string.Equals(leaf, "Skyfall", StringComparison.OrdinalIgnoreCase))
            {
                throw new SetupException(Loc.T(
                    "Kurulum klasörünün adı Skyfall olmalıdır: " + full,
                    "The install directory must end with Skyfall: " + full));
            }
            string[] parts = full.Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 3)
            {
                throw new SetupException(Loc.T("Kurulum klasörü çok sığ.", "Install directory is too shallow."));
            }
            if (Directory.Exists(Path.Combine(full, ".git")) || File.Exists(Path.Combine(full, ".git")))
            {
                throw new SetupException(Loc.T("Git çalışma klasörüne kurulum yapılmaz.", "Refusing to install into a Git checkout."));
            }
            if (Directory.Exists(full) || File.Exists(full))
            {
                FileAttributes attrs = File.GetAttributes(full);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new SetupException(Loc.T("Kurulum klasörü sembolik bağlantı olamaz.", "Install directory cannot be a symbolic link or junction."));
                }
                if ((attrs & FileAttributes.Directory) == 0)
                {
                    throw new SetupException(Loc.T("Kurulum yolu bir klasör değil.", "Install path is not a directory."));
                }
            }
        }

        private static void EnsureNotRunning(string installDir)
        {
            string prefix = installDir + "\\";
            string[] names = new string[] { "Skyfall", "Skyfall.Helper" };
            foreach (string name in names)
            {
                Process[] processes = Process.GetProcessesByName(name);
                foreach (Process process in processes)
                {
                    try
                    {
                        string path = process.MainModule.FileName;
                        if (!string.IsNullOrEmpty(path) && path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new SetupException(Loc.T(
                                "Skyfall (" + name + ") şu an çalışıyor. Kurulumdan önce uygulamayı kapatın.",
                                "Skyfall (" + name + ") is running from the install directory. Close it before installing."));
                        }
                    }
                    catch (SetupException)
                    {
                        throw;
                    }
                    catch
                    {
                        // A process we cannot inspect is not treated as blocking.
                    }
                    finally
                    {
                        process.Dispose();
                    }
                }
            }
        }

        private static void ExtractPayload(string stagingDir, Action<int, string> progress)
        {
            using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream(PayloadResourceName))
            {
                if (resource == null)
                {
                    throw new SetupException(Loc.T("Kurulum paketi exe içinde bulunamadı.", "Installer payload is missing from the executable."));
                }
                using (ZipArchive archive = new ZipArchive(resource, ZipArchiveMode.Read))
                {
                    long total = 0;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        if (entry.Length > 0) total += entry.Length;
                    }
                    if (total <= 0)
                    {
                        throw new SetupException(Loc.T("Kurulum paketi boş.", "Installer payload is empty."));
                    }
                    string stagingFull = Path.GetFullPath(stagingDir).TrimEnd('\\') + "\\";
                    byte[] buffer = new byte[128 * 1024];
                    long copied = 0;
                    int lastPercent = -1;
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string name = entry.FullName.Replace('/', '\\');
                        if (name.Length == 0) continue;
                        if (name.StartsWith("\\", StringComparison.Ordinal) || Path.IsPathRooted(name) || name.IndexOf(':') >= 0)
                        {
                            throw new SetupException(Loc.T("Kurulum paketinde geçersiz yol: ", "Invalid path in payload: ") + entry.FullName);
                        }
                        string[] segments = name.Split('\\');
                        foreach (string segment in segments)
                        {
                            if (segment == ".." || segment == ".")
                            {
                                throw new SetupException(Loc.T("Kurulum paketinde geçersiz yol: ", "Invalid path in payload: ") + entry.FullName);
                            }
                        }
                        string target = Path.GetFullPath(Path.Combine(stagingDir, name));
                        if (!target.StartsWith(stagingFull, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new SetupException(Loc.T("Kurulum paketi hedef klasörün dışına çıkıyor.", "Installer payload escapes the staging directory."));
                        }
                        bool isDirectory = entry.FullName.EndsWith("/", StringComparison.Ordinal) ||
                            entry.FullName.EndsWith("\\", StringComparison.Ordinal) ||
                            entry.Name.Length == 0;
                        if (isDirectory)
                        {
                            Directory.CreateDirectory(target);
                            continue;
                        }
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        using (Stream source = entry.Open())
                        using (FileStream destination = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        {
                            int read;
                            while ((read = source.Read(buffer, 0, buffer.Length)) > 0)
                            {
                                destination.Write(buffer, 0, read);
                                copied += read;
                                int percent = (int)(copied * 90 / total);
                                if (percent != lastPercent)
                                {
                                    lastPercent = percent;
                                    progress(percent, Loc.T("Dosyalar çıkarılıyor...", "Extracting files..."));
                                }
                            }
                        }
                    }
                }
            }
            progress(90, Loc.T("Dosyalar çıkarıldı.", "Files extracted."));
        }

        private static void VerifyStaged(string stagingDir)
        {
            foreach (string rel in RequiredStagedFiles)
            {
                string full = Path.Combine(stagingDir, rel);
                FileInfo info = new FileInfo(full);
                if (!info.Exists || info.Length <= 0)
                {
                    throw new SetupException(Loc.T("Kurulum paketi eksik: ", "Installer payload is incomplete: ") + rel);
                }
            }
            string appDir = Path.Combine(stagingDir, "resources", "app");
            if (!Directory.Exists(appDir))
            {
                throw new SetupException(Loc.T("Kurulum paketi uygulama klasörü eksik.", "Installer payload is missing the app directory."));
            }
            foreach (string file in Directory.GetFiles(appDir, "*", SearchOption.AllDirectories))
            {
                string name = Path.GetFileName(file);
                if (IsForbiddenName(name))
                {
                    throw new SetupException(Loc.T(
                        "Kurulum paketinde güvenlik dışı dosya bulundu: " + name,
                        "Refusing to install: forbidden sensitive file in payload: " + name));
                }
            }
        }

        private static bool IsForbiddenName(string name)
        {
            string lower = name.ToLowerInvariant();
            if (lower == ".env" || lower.StartsWith(".env.", StringComparison.Ordinal)) return true;
            if (lower.IndexOf("vault.bin", StringComparison.Ordinal) >= 0) return true;
            if (lower.IndexOf("memory.bin", StringComparison.Ordinal) >= 0) return true;
            if (lower == "config.json") return true;
            if (lower.EndsWith(".key", StringComparison.Ordinal) ||
                lower.EndsWith(".pem", StringComparison.Ordinal) ||
                lower.EndsWith(".pfx", StringComparison.Ordinal) ||
                lower.EndsWith(".p12", StringComparison.Ordinal))
            {
                return true;
            }
            return false;
        }

        private static void CreateShortcuts(string installDir, InstallerOptions options)
        {
            Directory.CreateDirectory(options.StartMenuDir);
            Directory.CreateDirectory(options.DesktopDir);
            string exePath = Path.Combine(installDir, "Skyfall.exe");
            string iconPath = Path.Combine(installDir, "skyfall.ico");
            CreateShortcut(Path.Combine(options.StartMenuDir, "Skyfall.lnk"), exePath, installDir, iconPath);
            CreateShortcut(Path.Combine(options.DesktopDir, "Skyfall.lnk"), exePath, installDir, iconPath);
        }

        private static void CreateShortcut(string shortcutPath, string exePath, string workingDir, string iconPath)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                throw new SetupException(Loc.T("Windows kısayol servisi (WScript.Shell) bulunamadı.", "Windows shortcut service (WScript.Shell) is unavailable."));
            }
            object shell = Activator.CreateInstance(shellType);
            try
            {
                object shortcut = shellType.InvokeMember(
                    "CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { shortcutPath });
                if (shortcut == null)
                {
                    throw new SetupException(Loc.T("Kısayol oluşturulamadı: ", "Could not create shortcut: ") + shortcutPath);
                }
                Type shortcutType = shortcut.GetType();
                shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { exePath });
                shortcutType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { "" });
                shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDir });
                shortcutType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconPath + ",0" });
                shortcutType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Skyfall - local-first voice and screen desktop agent" });
                shortcutType.InvokeMember("WindowStyle", BindingFlags.SetProperty, null, shortcut, new object[] { 1 });
                shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            finally
            {
                if (Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
            }
        }

        private static void VerifyFinal(string installDir, InstallerOptions options)
        {
            string[] required = new string[]
            {
                Path.Combine(installDir, "Skyfall.exe"),
                Path.Combine(installDir, "resources", "app", "dist", "desktop", "main.js"),
                Path.Combine(installDir, "resources", "app", "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows", "Skyfall.Helper.exe")
            };
            foreach (string path in required)
            {
                FileInfo info = new FileInfo(path);
                if (!info.Exists || info.Length <= 0)
                {
                    throw new SetupException(Loc.T("Kurulum doğrulanamadı: ", "Installation verification failed: ") + path);
                }
            }
            if (!options.NoShortcuts)
            {
                string[] shortcuts = new string[]
                {
                    Path.Combine(options.StartMenuDir, "Skyfall.lnk"),
                    Path.Combine(options.DesktopDir, "Skyfall.lnk")
                };
                foreach (string path in shortcuts)
                {
                    if (!File.Exists(path))
                    {
                        throw new SetupException(Loc.T("Kısayol doğrulanamadı: ", "Shortcut verification failed: ") + path);
                    }
                }
            }
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly InstallerOptions options;
        private readonly Label heading;
        private readonly Label status;
        private readonly ProgressBar progress;
        private bool installing;
        public int ExitCode = 1;

        public SetupForm(InstallerOptions options)
        {
            this.options = options;
            Text = Loc.T("Skyfall Kurulumu", "Skyfall Setup");
            ClientSize = new Size(500, 178);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            heading = new Label();
            heading.Text = Loc.T("Skyfall kuruluyor", "Installing Skyfall");
            heading.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            heading.AutoSize = true;
            heading.Location = new Point(24, 22);
            Controls.Add(heading);

            status = new Label();
            status.Text = Loc.T("Hazırlanıyor...", "Preparing...");
            status.AutoSize = false;
            status.Size = new Size(452, 44);
            status.Location = new Point(24, 64);
            Controls.Add(status);

            progress = new ProgressBar();
            progress.Location = new Point(24, 120);
            progress.Size = new Size(452, 22);
            progress.Minimum = 0;
            progress.Maximum = 100;
            progress.Style = ProgressBarStyle.Continuous;
            Controls.Add(progress);

            Shown += OnShown;
            FormClosing += OnFormClosing;
        }

        private void OnShown(object sender, EventArgs e)
        {
            if (installing) return;
            installing = true;
            Task.Run(delegate
            {
                try
                {
                    PayloadInstaller.Install(options, delegate(int percent, string text)
                    {
                        int scaled = (int)(percent * 0.9);
                        SetProgress(scaled, text);
                    });
                    BeginInvoke(new Action(delegate
                    {
                        progress.Value = 100;
                        status.Text = Loc.T("Kurulum tamamlandı. Skyfall başlatılıyor...", "Installation complete. Starting Skyfall...");
                        installing = false;
                        ExitCode = 0;
                        Close();
                    }));
                }
                catch (Exception ex)
                {
                    PayloadInstaller.Log(options, "SKYFALL_SETUP_APP_FAIL " + PayloadInstaller.OneLine(ex.Message));
                    try
                    {
                        BeginInvoke(new Action(delegate
                        {
                            installing = false;
                            ExitCode = 1;
                            MessageBox.Show(this, ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                            Close();
                        }));
                    }
                    catch
                    {
                        // The form may already be gone.
                    }
                }
            });
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (installing && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
            }
        }

        private void SetProgress(int percent, string text)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action<int, string>(SetProgress), percent, text); } catch { }
                return;
            }
            if (percent < 0) percent = 0;
            if (percent > 100) percent = 100;
            progress.Value = percent;
            if (!string.IsNullOrEmpty(text)) status.Text = text;
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Loc.Turkish = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("tr", StringComparison.OrdinalIgnoreCase);
            InstallerOptions options;
            try
            {
                options = InstallerOptions.Parse(args);
            }
            catch (Exception ex)
            {
                if (!HasFlag(args, "--quiet") && !HasFlag(args, "--silent") && !HasFlag(args, "/S") && !HasFlag(args, "/s"))
                {
                    MessageBox.Show(ex.Message, Loc.T("Skyfall Kurulumu", "Skyfall Setup"), MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return 2;
            }
            if (!IsAdministrator() && NeedsElevation(options.InstallDir))
            {
                return TryElevate(args, options);
            }
            if (options.Quiet)
            {
                try
                {
                    PayloadInstaller.Install(options, delegate(int percent, string text) { });
                    return 0;
                }
                catch (Exception ex)
                {
                    PayloadInstaller.Log(options, "SKYFALL_SETUP_APP_FAIL " + PayloadInstaller.OneLine(ex.Message));
                    return 1;
                }
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            SetupForm form = new SetupForm(options);
            Application.Run(form);
            int code = form.ExitCode;
            form.Dispose();
            return code;
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string arg in args)
            {
                if (string.Equals(arg, flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static bool IsAdministrator()
        {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            {
                WindowsPrincipal principal = new WindowsPrincipal(identity);
                return principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
        }

        private static bool NeedsElevation(string installDir)
        {
            string programFiles = Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)).TrimEnd('\\') + "\\";
            string target = Path.GetFullPath(installDir).TrimEnd('\\');
            return target.StartsWith(programFiles, StringComparison.OrdinalIgnoreCase);
        }

        private static int TryElevate(string[] args, InstallerOptions options)
        {
            string exePath = Assembly.GetExecutingAssembly().Location;
            ProcessStartInfo start = new ProcessStartInfo();
            start.FileName = exePath;
            start.Arguments = BuildArgumentLine(args);
            start.UseShellExecute = true;
            start.Verb = "runas";
            try
            {
                Process elevated = Process.Start(start);
                if (elevated == null)
                {
                    throw new SetupException(Loc.T("Yönetici izni istenemedi.", "Could not request Administrator approval."));
                }
                elevated.WaitForExit();
                return elevated.ExitCode;
            }
            catch (System.ComponentModel.Win32Exception ex)
            {
                if (ex.NativeErrorCode == 1223)
                {
                    PayloadInstaller.Log(options, "SKYFALL_SETUP_APP_FAIL elevation_cancelled");
                    if (!options.Quiet)
                    {
                        MessageBox.Show(
                            Loc.T("Kurulum için yönetici izni gerekli.", "Administrator approval is required to install Skyfall."),
                            Loc.T("Skyfall Kurulumu", "Skyfall Setup"),
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Warning);
                    }
                    return 1;
                }
                throw;
            }
            catch (Exception ex)
            {
                PayloadInstaller.Log(options, "SKYFALL_SETUP_APP_FAIL " + PayloadInstaller.OneLine(ex.Message));
                if (!options.Quiet)
                {
                    MessageBox.Show(ex.Message, Loc.T("Skyfall Kurulumu", "Skyfall Setup"), MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return 1;
            }
        }

        private static string BuildArgumentLine(string[] args)
        {
            StringBuilder line = new StringBuilder();
            foreach (string arg in args)
            {
                if (line.Length > 0) line.Append(' ');
                line.Append(QuoteArgument(arg));
            }
            return line.ToString();
        }

        private static string QuoteArgument(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"', '\n' }) < 0)
            {
                return arg;
            }
            StringBuilder quoted = new StringBuilder();
            quoted.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    quoted.Append('\\', backslashes * 2 + 1);
                    quoted.Append('"');
                    backslashes = 0;
                }
                else
                {
                    quoted.Append('\\', backslashes);
                    quoted.Append(c);
                    backslashes = 0;
                }
            }
            quoted.Append('\\', backslashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }
    }
}
