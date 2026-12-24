using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Xml.Linq;

namespace ShepherdReader
{
    // "page2.jpg" must sort before "page10.jpg". Plain ordinal comparison gets comic page order
    // wrong on almost every archive, which is why scanned comics so often open shuffled.
    sealed class NaturalComparer : IComparer<string>
    {
        public static readonly NaturalComparer Instance = new NaturalComparer();

        public int Compare(string a, string b)
        {
            if (ReferenceEquals(a, b)) return 0;
            if (a == null) return -1;
            if (b == null) return 1;
            int i = 0, j = 0;
            while (i < a.Length && j < b.Length)
            {
                char ca = a[i], cb = b[j];
                bool da = ca >= '0' && ca <= '9', db = cb >= '0' && cb <= '9';
                if (da && db)
                {
                    int si = i, sj = j;
                    while (i < a.Length && a[i] >= '0' && a[i] <= '9') i++;
                    while (j < b.Length && b[j] >= '0' && b[j] <= '9') j++;
                    string na = a.Substring(si, i - si).TrimStart('0');
                    string nb = b.Substring(sj, j - sj).TrimStart('0');
                    if (na.Length != nb.Length) return na.Length < nb.Length ? -1 : 1;
                    int c = string.CompareOrdinal(na, nb);
                    if (c != 0) return c;
                }
                else
                {
                    int c = char.ToLowerInvariant(ca).CompareTo(char.ToLowerInvariant(cb));
                    if (c != 0) return c;
                    i++; j++;
                }
            }
            if (i < a.Length) return 1;
            if (j < b.Length) return -1;
            return 0;
        }
    }

    static class Media
    {
        static readonly Dictionary<string, string> ByExt = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".jpg", "image/jpeg" }, { ".jpeg", "image/jpeg" }, { ".jpe", "image/jpeg" },
            { ".png", "image/png" }, { ".gif", "image/gif" }, { ".webp", "image/webp" },
            { ".bmp", "image/bmp" }, { ".avif", "image/avif" }, { ".jfif", "image/jpeg" },
            { ".svg", "image/svg+xml" },
            { ".xhtml", "application/xhtml+xml" }, { ".html", "text/html" }, { ".htm", "text/html" },
            { ".css", "text/css" },   // and no script: nothing out of a book or a folder is one of the app's
            { ".ttf", "font/ttf" }, { ".otf", "font/otf" }, { ".woff", "font/woff" }, { ".woff2", "font/woff2" },
            { ".xml", "application/xml" }, { ".ncx", "application/x-dtbncx+xml" },
            { ".opf", "application/oebps-package+xml" },
            { ".mp3", "audio/mpeg" }, { ".m4a", "audio/mp4" }, { ".mp4", "video/mp4" },
            { ".json", "application/json" }, { ".txt", "text/plain" },
        };

        public static string Of(string path)
        {
            string t;
            return ByExt.TryGetValue(Path.GetExtension(path ?? ""), out t) ? t : "application/octet-stream";
        }

        /// <summary>A kind of file the engine will repeat in its answer. A book writes the kinds of its own files, so the words are
        /// read before they are used: a kind and nothing else (a line break here would let a book add to the answer), and never a
        /// script's, because the page runs any script this engine hands out.</summary>
        public static bool Plain(string type)
        {
            if (string.IsNullOrEmpty(type) || type.Length > 100 || type.IndexOf('/') <= 0) return false;
            foreach (char c in type)
                if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '/' || c == '+' || c == '-' || c == '.')) return false;
            return type.IndexOf("script", StringComparison.OrdinalIgnoreCase) < 0;
        }

        public static bool IsImage(string path)
        {
            string t = Of(path);
            return t.StartsWith("image/", StringComparison.Ordinal) && t != "image/svg+xml";
        }
    }

    // External unpacker discovery. RAR has no in-box decoder; WinRAR's UnRAR.exe (or 7-Zip) does the
    // job when present. Absent either, .cbr reports a clear reason instead of failing opaquely.
    static class Unpacker
    {
        static string cachedRar; static bool rarProbed;

        public static string RarTool
        {
            get
            {
                if (rarProbed) return cachedRar;
                rarProbed = true;
                string[] candidates =
                {
                    @"C:\Program Files\WinRAR\UnRAR.exe",
                    @"C:\Program Files\WinRAR\Rar.exe",
                    @"C:\Program Files (x86)\WinRAR\UnRAR.exe",
                    @"C:\Program Files\7-Zip\7z.exe",
                    @"C:\Program Files (x86)\7-Zip\7z.exe",
                };
                foreach (string c in candidates) { if (File.Exists(c)) { cachedRar = c; break; } }
                return cachedRar;
            }
        }

        public static bool IsSevenZip(string tool)
        {
            return tool != null && Path.GetFileName(tool).StartsWith("7z", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>Extract everything from a rar/7z into destDir. Returns true on success.</summary>
        public static bool ExtractAll(string archive, string destDir)
        {
            string tool = RarTool;
            if (tool == null) return false;
            try
            {
                Directory.CreateDirectory(destDir);
                // -y assume yes, -inul suppress output (unrar), -o+ overwrite
                string args = IsSevenZip(tool)
                    ? "x -y -bso0 -bsp0 \"" + archive + "\" -o\"" + destDir.TrimEnd('\\') + "\""
                    : "x -y -inul -o+ \"" + archive + "\" \"" + destDir.TrimEnd('\\') + "\\\"";
                ProcessStartInfo psi = new ProcessStartInfo(tool, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (Process p = Process.Start(psi))
                {
                    p.StandardOutput.ReadToEnd();
                    p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(10 * 60 * 1000)) { try { p.Kill(); } catch { } return false; }
                    // unrar returns 1 for warnings (e.g. skipped files) but still extracts
                    if (p.ExitCode != 0 && p.ExitCode != 1) return false;
                }
                return true;
            }
            catch { return false; }
        }
    }

    // ---------------------------------------------------------------------------------------

    /// <summary>One page of a comic: an image, addressed by index.</summary>
    class ComicPage
    {
        public int Index;
        public string Name;            // entry name inside the archive (or cache file path)
        public string ContentType;
    }

    // A paged image book (.cbz/.cbr). Two strategies:
    //
    //   ZIP  - read straight out of the archive. The central directory is in memory and each entry
    //          inflates independently, so random access is genuinely cheap. No disk bloat.
    //   RAR  - extract once into the page cache, then serve plain files. RAR (especially solid
    //          archives) has no usable random access; re-seeking per page is what makes other
    //          readers stutter on .cbr. This is Cover's disk-cache trick, applied only where needed.
    //
    // Instances are held open per reading session and disposed when the book closes.
    class ComicSource : IDisposable
    {
        readonly List<ComicPage> pages = new List<ComicPage>();
        ZipArchive zip;
        FileStream zipStream;
        string cacheDir;               // set when pages are on disk (rar path)
        readonly object gate = new object();

        public string Error { get; private set; }
        public int PageCount { get { return pages.Count; } }
        public bool FromCache { get { return cacheDir != null; } }

        public static ComicSource Open(Book b, string pageCacheRoot)
        {
            ComicSource s = new ComicSource();
            try
            {
                switch (b.Type)
                {
                    case BookType.Cbz: s.OpenZip(b.Path); break;
                    case BookType.Cbr: s.OpenViaCache(b, pageCacheRoot); break;
                    case BookType.Cb7: s.OpenViaCache(b, pageCacheRoot); break;
                    default: s.Error = "not a comic archive"; break;
                }
            }
            catch (Exception ex) { s.Error = ex.Message; }
            if (s.Error == null && s.pages.Count == 0) s.Error = "no images found in archive";
            return s;
        }

        void OpenZip(string path)
        {
            zipStream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 65536);
            zip = new ZipArchive(zipStream, ZipArchiveMode.Read, false, Encoding.UTF8);
            List<ZipArchiveEntry> imgs = zip.Entries
                .Where(e => e.Length > 0 && Media.IsImage(e.FullName))
                .ToList();
            imgs.Sort((x, y) => NaturalComparer.Instance.Compare(x.FullName, y.FullName));
            for (int i = 0; i < imgs.Count; i++)
                pages.Add(new ComicPage { Index = i, Name = imgs[i].FullName, ContentType = Media.Of(imgs[i].FullName) });
        }

        void OpenViaCache(Book b, string pageCacheRoot)
        {
            if (Unpacker.RarTool == null)
            {
                Error = b.Type == BookType.Cb7
                    ? "7-Zip is required to open .cb7 files (install 7-Zip, then reopen)"
                    : "WinRAR or 7-Zip is required to open .cbr files";
                return;
            }
            string dir = Path.Combine(pageCacheRoot, b.Id);
            string stamp = Path.Combine(dir, ".complete");
            bool ready = File.Exists(stamp) && File.ReadAllText(stamp).Trim() == b.MTime.ToString(CultureInfo.InvariantCulture);
            if (!ready)
            {
                try { if (Directory.Exists(dir)) Directory.Delete(dir, true); } catch { }
                if (!Unpacker.ExtractAll(b.Path, dir)) { Error = "could not extract archive"; return; }
                try { File.WriteAllText(stamp, b.MTime.ToString(CultureInfo.InvariantCulture)); } catch { }
            }
            cacheDir = dir;
            List<string> files = new List<string>();
            CollectImages(dir, 0, files);
            files.Sort(NaturalComparer.Instance);
            for (int i = 0; i < files.Count; i++)
                pages.Add(new ComicPage { Index = i, Name = files[i], ContentType = Media.Of(files[i]) });
        }

        static void CollectImages(string dir, int depth, List<string> outp)
        {
            if (depth > 8) return;
            IEnumerable<string> entries;
            try { entries = Directory.EnumerateFileSystemEntries(dir); } catch { return; }
            foreach (string e in entries)
            {
                FileAttributes a;
                try { a = File.GetAttributes(e); } catch { continue; }
                if ((a & FileAttributes.Directory) != 0) CollectImages(e, depth + 1, outp);
                else if (Media.IsImage(e)) outp.Add(e);
            }
        }

        public ComicPage PageAt(int index)
        {
            if (index < 0 || index >= pages.Count) return null;
            return pages[index];
        }

        public byte[] Read(int index, out string contentType)
        {
            contentType = "application/octet-stream";
            ComicPage p = PageAt(index);
            if (p == null) return null;
            contentType = p.ContentType;
            if (cacheDir != null)
            {
                try { return File.ReadAllBytes(p.Name); } catch { return null; }
            }
            // ZipArchive is not thread-safe; page requests arrive concurrently from the viewer.
            lock (gate)
            {
                try
                {
                    ZipArchiveEntry e = zip.GetEntry(p.Name);
                    if (e == null) return null;
                    using (Stream s = e.Open())
                    using (MemoryStream ms = new MemoryStream((int)Math.Max(1024, e.Length)))
                    {
                        s.CopyTo(ms);
                        return ms.ToArray();
                    }
                }
                catch { return null; }
            }
        }

        public string PagesJson()
        {
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < pages.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append("{\"i\":").Append(i).Append(",\"name\":");
                Json.WriteString(sb, Path.GetFileName(pages[i].Name));
                sb.Append('}');
            }
            sb.Append(']');
            return sb.ToString();
        }

        public void Dispose()
        {
            try { if (zip != null) zip.Dispose(); } catch { }
            try { if (zipStream != null) zipStream.Dispose(); } catch { }
            zip = null; zipStream = null;
        }
    }

    // ---------------------------------------------------------------------------------------

    class EpubChapter
    {
        public string Id;
        public string Href;            // zip-relative, already resolved against the OPF directory
        public string ContentType;
    }

    class EpubTocItem
    {
        public string Label;
        public string Href;
        public int Depth;
    }

    // EPUB reader: container.xml -> OPF -> spine/manifest/metadata, plus a TOC from either the
    // EPUB 3 nav document or the EPUB 2 NCX. Aquile is the only one of the three scanned readers
    // that handles EPUB properly; this reproduces that pipeline. Chapter XHTML and every resource
    // it references are served over the loopback server so relative URLs inside the book resolve.
    class EpubSource : IDisposable
    {
        ZipArchive zip;
        FileStream stream;
        readonly object gate = new object();
        readonly Dictionary<string, string> manifestTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public string Error { get; private set; }
        public string Title { get; private set; }
        public string Author { get; private set; }
        public string Language { get; private set; }
        public string Series { get; private set; }
        public int SeriesIndex { get; private set; }
        public string OpfDir { get; private set; }
        public string CoverHref { get; private set; }
        public List<EpubChapter> Spine { get; private set; }
        public List<EpubTocItem> Toc { get; private set; }

        EpubSource()
        {
            Spine = new List<EpubChapter>();
            Toc = new List<EpubTocItem>();
            SeriesIndex = -1;
        }

        public static EpubSource Open(string path)
        {
            EpubSource e = new EpubSource();
            try { e.Load(path); }
            catch (Exception ex) { e.Error = ex.Message; }
            if (e.Error == null && e.Spine.Count == 0) e.Error = "epub has no readable spine";
            return e;
        }

        static readonly XNamespace NsContainer = "urn:oasis:names:tc:opendocument:xmlns:container";
        static readonly XNamespace NsOpf = "http://www.idpf.org/2007/opf";
        static readonly XNamespace NsDc = "http://purl.org/dc/elements/1.1/";
        static readonly XNamespace NsNcx = "http://www.daisy.org/z3986/2005/ncx/";
        static readonly XNamespace NsXhtml = "http://www.w3.org/1999/xhtml";
        static readonly XNamespace NsEpub = "http://www.idpf.org/2007/ops";

        void Load(string path)
        {
            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 65536);
            zip = new ZipArchive(stream, ZipArchiveMode.Read, false, Encoding.UTF8);

            string containerXml = ReadText("META-INF/container.xml");
            if (containerXml == null) throw new InvalidDataException("missing META-INF/container.xml");
            XDocument cdoc = XDocument.Parse(containerXml);
            XElement rootfile = cdoc.Descendants(NsContainer + "rootfile").FirstOrDefault()
                                ?? cdoc.Descendants().FirstOrDefault(x => x.Name.LocalName == "rootfile");
            if (rootfile == null) throw new InvalidDataException("container.xml has no rootfile");
            string opfPath = (string)rootfile.Attribute("full-path");
            if (string.IsNullOrEmpty(opfPath)) throw new InvalidDataException("rootfile has no full-path");
            opfPath = Norm(opfPath);
            OpfDir = ZipDir(opfPath);

            string opfXml = ReadText(opfPath);
            if (opfXml == null) throw new InvalidDataException("missing OPF at " + opfPath);
            XDocument opf = XDocument.Parse(opfXml);

            ReadMetadata(opf);

            // manifest: id -> href (resolved), media-type
            Dictionary<string, string> hrefById = new Dictionary<string, string>(StringComparer.Ordinal);
            string navHref = null, ncxId = null;
            XElement manifest = FindChild(opf.Root, "manifest");
            if (manifest != null)
            {
                foreach (XElement item in manifest.Elements().Where(x => x.Name.LocalName == "item"))
                {
                    string id = (string)item.Attribute("id");
                    string href = (string)item.Attribute("href");
                    string mt = (string)item.Attribute("media-type") ?? "";
                    string props = (string)item.Attribute("properties") ?? "";
                    if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(href)) continue;
                    string resolved = Resolve(OpfDir, href);
                    hrefById[id] = resolved;
                    manifestTypes[resolved] = mt.Length > 0 ? mt : Media.Of(resolved);
                    if (props.Split(' ').Contains("nav")) navHref = resolved;
                    if (props.Split(' ').Contains("cover-image")) CoverHref = resolved;
                    if (mt == "application/x-dtbncx+xml") ncxId = id;
                }
            }

            XElement spine = FindChild(opf.Root, "spine");
            if (spine != null)
            {
                string tocAttr = (string)spine.Attribute("toc");
                if (!string.IsNullOrEmpty(tocAttr)) ncxId = tocAttr;
                foreach (XElement iref in spine.Elements().Where(x => x.Name.LocalName == "itemref"))
                {
                    string idref = (string)iref.Attribute("idref");
                    string linear = (string)iref.Attribute("linear");
                    if (string.IsNullOrEmpty(idref)) continue;
                    if (string.Equals(linear, "no", StringComparison.OrdinalIgnoreCase)) continue;
                    string href;
                    if (!hrefById.TryGetValue(idref, out href)) continue;
                    string ct;
                    if (!manifestTypes.TryGetValue(href, out ct)) ct = Media.Of(href);
                    Spine.Add(new EpubChapter { Id = idref, Href = href, ContentType = ct });
                }
            }

            if (CoverHref == null) CoverHref = GuessCover(opf, hrefById);

            if (navHref != null) ReadNav(navHref);
            if (Toc.Count == 0 && ncxId != null)
            {
                string ncxHref;
                if (hrefById.TryGetValue(ncxId, out ncxHref)) ReadNcx(ncxHref);
            }
            if (Toc.Count == 0)
            {
                // no TOC in the file: fall back to the spine so navigation still works
                for (int i = 0; i < Spine.Count; i++)
                    Toc.Add(new EpubTocItem { Label = "Section " + (i + 1), Href = Spine[i].Href, Depth = 0 });
            }
        }

        static XElement FindChild(XElement root, string localName)
        {
            if (root == null) return null;
            return root.Elements().FirstOrDefault(x => x.Name.LocalName == localName);
        }

        void ReadMetadata(XDocument opf)
        {
            XElement meta = FindChild(opf.Root, "metadata");
            if (meta == null) return;
            Title = TextOf(meta.Elements().FirstOrDefault(x => x.Name.LocalName == "title"));
            Author = TextOf(meta.Elements().FirstOrDefault(x => x.Name.LocalName == "creator"));
            Language = TextOf(meta.Elements().FirstOrDefault(x => x.Name.LocalName == "language"));

            // Calibre writes series as <meta name="calibre:series" content="..."/>
            foreach (XElement m in meta.Elements().Where(x => x.Name.LocalName == "meta"))
            {
                string name = (string)m.Attribute("name");
                string content = (string)m.Attribute("content");
                if (name == null || content == null) continue;
                if (name.Equals("calibre:series", StringComparison.OrdinalIgnoreCase)) Series = content.Trim();
                else if (name.Equals("calibre:series_index", StringComparison.OrdinalIgnoreCase))
                {
                    double d;
                    if (double.TryParse(content, NumberStyles.Float, CultureInfo.InvariantCulture, out d)) SeriesIndex = (int)d;
                }
            }
        }

        static string TextOf(XElement e) { return e == null ? null : (e.Value ?? "").Trim(); }

        string GuessCover(XDocument opf, Dictionary<string, string> hrefById)
        {
            // EPUB 2: <meta name="cover" content="<manifest id>"/>
            XElement meta = FindChild(opf.Root, "metadata");
            if (meta != null)
            {
                XElement cm = meta.Elements().FirstOrDefault(x =>
                    x.Name.LocalName == "meta" && string.Equals((string)x.Attribute("name"), "cover", StringComparison.OrdinalIgnoreCase));
                if (cm != null)
                {
                    string id = (string)cm.Attribute("content");
                    string href;
                    if (id != null && hrefById.TryGetValue(id, out href) && Media.IsImage(href)) return href;
                }
            }
            // last resort: an image in the manifest whose name looks like a cover
            return manifestTypes.Keys.FirstOrDefault(h =>
                Media.IsImage(h) && Path.GetFileNameWithoutExtension(h).IndexOf("cover", StringComparison.OrdinalIgnoreCase) >= 0);
        }

        void ReadNav(string navHref)
        {
            string xml = ReadText(navHref);
            if (xml == null) return;
            XDocument doc;
            try { doc = XDocument.Parse(xml); } catch { return; }
            string navDir = ZipDir(navHref);
            XElement nav = doc.Descendants().FirstOrDefault(x =>
                x.Name.LocalName == "nav" && string.Equals((string)x.Attribute(NsEpub + "type"), "toc", StringComparison.OrdinalIgnoreCase));
            if (nav == null) nav = doc.Descendants().FirstOrDefault(x => x.Name.LocalName == "nav");
            if (nav == null) return;
            XElement ol = nav.Descendants().FirstOrDefault(x => x.Name.LocalName == "ol");
            if (ol != null) WalkNavList(ol, navDir, 0);
        }

        void WalkNavList(XElement ol, string baseDir, int depth)
        {
            if (depth > 8) return;
            foreach (XElement li in ol.Elements().Where(x => x.Name.LocalName == "li"))
            {
                XElement a = li.Elements().FirstOrDefault(x => x.Name.LocalName == "a" || x.Name.LocalName == "span");
                if (a != null)
                {
                    string href = (string)a.Attribute("href");
                    string label = (a.Value ?? "").Trim();
                    Toc.Add(new EpubTocItem
                    {
                        Label = label.Length > 0 ? label : "Section " + (Toc.Count + 1),
                        Href = string.IsNullOrEmpty(href) ? null : Resolve(baseDir, href),
                        Depth = depth
                    });
                }
                XElement child = li.Elements().FirstOrDefault(x => x.Name.LocalName == "ol");
                if (child != null) WalkNavList(child, baseDir, depth + 1);
            }
        }

        void ReadNcx(string ncxHref)
        {
            string xml = ReadText(ncxHref);
            if (xml == null) return;
            XDocument doc;
            try { doc = XDocument.Parse(xml); } catch { return; }
            string baseDir = ZipDir(ncxHref);
            XElement map = doc.Descendants().FirstOrDefault(x => x.Name.LocalName == "navMap");
            if (map == null) return;
            WalkNcx(map, baseDir, 0);
        }

        void WalkNcx(XElement parent, string baseDir, int depth)
        {
            if (depth > 8) return;
            foreach (XElement pt in parent.Elements().Where(x => x.Name.LocalName == "navPoint"))
            {
                XElement lbl = pt.Elements().FirstOrDefault(x => x.Name.LocalName == "navLabel");
                XElement txt = lbl == null ? null : lbl.Elements().FirstOrDefault(x => x.Name.LocalName == "text");
                XElement content = pt.Elements().FirstOrDefault(x => x.Name.LocalName == "content");
                string src = content == null ? null : (string)content.Attribute("src");
                string label = txt == null ? null : (txt.Value ?? "").Trim();
                Toc.Add(new EpubTocItem
                {
                    Label = string.IsNullOrEmpty(label) ? "Section " + (Toc.Count + 1) : label,
                    Href = string.IsNullOrEmpty(src) ? null : Resolve(baseDir, src),
                    Depth = depth
                });
                WalkNcx(pt, baseDir, depth + 1);
            }
        }

        // ---- zip path helpers: EPUB hrefs are relative and may contain ../ ----

        internal static string Norm(string p)
        {
            if (p == null) return null;
            return p.Replace('\\', '/').TrimStart('/');
        }

        internal static string ZipDir(string p)
        {
            p = Norm(p);
            int i = p.LastIndexOf('/');
            return i < 0 ? "" : p.Substring(0, i);
        }

        internal static string Resolve(string baseDir, string href)
        {
            if (string.IsNullOrEmpty(href)) return href;
            int hash = href.IndexOf('#');
            if (hash >= 0) href = href.Substring(0, hash);
            try { href = Uri.UnescapeDataString(href); } catch { }
            href = Norm(href);
            if (href.Length == 0) return href;
            if (href.StartsWith("http:", StringComparison.OrdinalIgnoreCase) ||
                href.StartsWith("https:", StringComparison.OrdinalIgnoreCase) ||
                href.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return href;

            List<string> parts = new List<string>();
            if (!string.IsNullOrEmpty(baseDir)) parts.AddRange(baseDir.Split('/'));
            foreach (string seg in href.Split('/'))
            {
                if (seg.Length == 0 || seg == ".") continue;
                if (seg == "..") { if (parts.Count > 0) parts.RemoveAt(parts.Count - 1); continue; }
                parts.Add(seg);
            }
            return string.Join("/", parts);
        }

        ZipArchiveEntry Entry(string zipPath)
        {
            if (zip == null || zipPath == null) return null;
            string want = Norm(zipPath);
            ZipArchiveEntry e = zip.GetEntry(want);
            if (e != null) return e;
            // some producers write differently-cased or backslashed names
            return zip.Entries.FirstOrDefault(x => string.Equals(Norm(x.FullName), want, StringComparison.OrdinalIgnoreCase));
        }

        public string ReadText(string zipPath)
        {
            byte[] b = ReadBytes(zipPath);
            if (b == null) return null;
            return DecodeText(b);
        }

        internal static string DecodeText(byte[] b)
        {
            if (b.Length >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) return new UTF8Encoding(false).GetString(b, 3, b.Length - 3);
            if (b.Length >= 2 && b[0] == 0xFF && b[1] == 0xFE) return Encoding.Unicode.GetString(b, 2, b.Length - 2);
            if (b.Length >= 2 && b[0] == 0xFE && b[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(b, 2, b.Length - 2);
            return new UTF8Encoding(false).GetString(b);
        }

        public byte[] ReadBytes(string zipPath)
        {
            lock (gate)
            {
                try
                {
                    ZipArchiveEntry e = Entry(zipPath);
                    if (e == null) return null;
                    using (Stream s = e.Open())
                    using (MemoryStream ms = new MemoryStream((int)Math.Max(1024, e.Length)))
                    {
                        s.CopyTo(ms);
                        return ms.ToArray();
                    }
                }
                catch { return null; }
            }
        }

        public string ContentTypeOf(string zipPath)
        {
            string ct;
            if (zipPath != null && manifestTypes.TryGetValue(Norm(zipPath), out ct) && Media.Plain(ct)) return ct;
            return Media.Of(zipPath);
        }

        public string ManifestJson()
        {
            StringBuilder sb = new StringBuilder(4096);
            sb.Append("{\"title\":"); Json.WriteString(sb, Title ?? "");
            sb.Append(",\"author\":"); Json.WriteString(sb, Author ?? "");
            sb.Append(",\"language\":"); Json.WriteString(sb, Language ?? "");
            if (Series != null) { sb.Append(",\"series\":"); Json.WriteString(sb, Series); }
            if (SeriesIndex >= 0) sb.Append(",\"seriesIndex\":").Append(SeriesIndex);
            if (CoverHref != null) { sb.Append(",\"cover\":"); Json.WriteString(sb, CoverHref); }
            sb.Append(",\"spine\":[");
            for (int i = 0; i < Spine.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append("{\"i\":").Append(i).Append(",\"href\":");
                Json.WriteString(sb, Spine[i].Href);
                sb.Append('}');
            }
            sb.Append("],\"toc\":[");
            for (int i = 0; i < Toc.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append("{\"label\":"); Json.WriteString(sb, Toc[i].Label);
                sb.Append(",\"href\":"); Json.WriteString(sb, Toc[i].Href);
                sb.Append(",\"depth\":").Append(Toc[i].Depth).Append('}');
            }
            sb.Append("]}");
            return sb.ToString();
        }

        public void Dispose()
        {
            try { if (zip != null) zip.Dispose(); } catch { }
            try { if (stream != null) stream.Dispose(); } catch { }
            zip = null; stream = null;
        }
    }
}
