param(
  [int]$Port = 8787,
  [string]$Root = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'

$csharp = @"
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

public class MiniStaticServer
{
    private readonly string _root;
    private readonly int _port;
    private TcpListener _listener;
    private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        { ".html", "text/html; charset=utf-8" },
        { ".css",  "text/css; charset=utf-8" },
        { ".js",   "application/javascript; charset=utf-8" },
        { ".mjs",  "application/javascript; charset=utf-8" },
        { ".json", "application/json; charset=utf-8" },
        { ".webmanifest", "application/manifest+json; charset=utf-8" },
        { ".svg",  "image/svg+xml" },
        { ".png",  "image/png" },
        { ".jpg",  "image/jpeg" },
        { ".jpeg", "image/jpeg" },
        { ".gif",  "image/gif" },
        { ".webp", "image/webp" },
        { ".ico",  "image/x-icon" },
        { ".txt",  "text/plain; charset=utf-8" }
    };

    public MiniStaticServer(string root, int port)
    {
        _root = Path.GetFullPath(root);
        _port = port;
    }

    public void Start()
    {
        _listener = new TcpListener(IPAddress.Loopback, _port);
        _listener.Start();
        Console.WriteLine("The Final Reel local server listening at http://localhost:" + _port + "/");
        Console.Out.Flush();

        while (true)
        {
            TcpClient client = _listener.AcceptTcpClient();
            ThreadPool.QueueUserWorkItem(_ => HandleClient(client));
        }
    }

    private void HandleClient(TcpClient client)
    {
        using (client)
        {
            client.ReceiveTimeout = 5000;
            client.SendTimeout = 5000;
            try
            {
                using (NetworkStream stream = client.GetStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.ASCII, false, 4096, true))
                {
                    string requestLine = reader.ReadLine();
                    if (string.IsNullOrWhiteSpace(requestLine)) return;

                    // Drain headers
                    string line;
                    while (!string.IsNullOrEmpty(line = reader.ReadLine())) { }

                    string[] parts = requestLine.Split(' ');
                    if (parts.Length < 2) return;

                    string rawPath = parts[1];
                    int qIdx = rawPath.IndexOf('?');
                    if (qIdx >= 0) rawPath = rawPath.Substring(0, qIdx);
                    rawPath = Uri.UnescapeDataString(rawPath);

                    if (string.IsNullOrEmpty(rawPath) || rawPath == "/")
                        rawPath = "/index.html";

                    if (rawPath == "/api/state")
                    {
                        byte[] stub = Encoding.UTF8.GetBytes("{\"staticPreview\":true}");
                        WriteResponse(stream, "200 OK", "application/json; charset=utf-8", stub);
                        return;
                    }

                    string rel = rawPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
                    string fullPath = Path.GetFullPath(Path.Combine(_root, rel));

                    if (!fullPath.StartsWith(_root, StringComparison.OrdinalIgnoreCase) || !File.Exists(fullPath))
                    {
                        byte[] notFound = Encoding.UTF8.GetBytes("404 Not Found");
                        WriteResponse(stream, "404 Not Found", "text/plain; charset=utf-8", notFound);
                        return;
                    }

                    string ext = Path.GetExtension(fullPath);
                    string mime = MimeTypes.ContainsKey(ext) ? MimeTypes[ext] : "application/octet-stream";
                    byte[] body = File.ReadAllBytes(fullPath);
                    WriteResponse(stream, "200 OK", mime, body);
                }
            }
            catch
            {
                // Ignore transient client disconnects
            }
        }
    }

    private static void WriteResponse(NetworkStream stream, string status, string contentType, byte[] body)
    {
        string headers =
            "HTTP/1.1 " + status + "\r\n" +
            "Content-Type: " + contentType + "\r\n" +
            "Content-Length: " + body.Length + "\r\n" +
            "Cache-Control: no-cache\r\n" +
            "Connection: close\r\n\r\n";
        byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
        stream.Write(headerBytes, 0, headerBytes.Length);
        stream.Write(body, 0, body.Length);
        stream.Flush();
    }
}
"@

if (-not ("MiniStaticServer" -as [type])) {
  Add-Type -TypeDefinition $csharp -Language CSharp
}

$server = New-Object MiniStaticServer($Root, $Port)
$server.Start()
