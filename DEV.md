The tutorial below shows how to setup this code with a public domain on a Debian-based server, only for people who used Nginx and LetsEncrypt (Certbot) before.

# 1. System Packages & Node.js

```sh
sudo apt update && sudo apt install -y curl git xvfb nginx certbot python3-certbot-nginx

# Install Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

# 2. Project Setup & Dependencies

```sh
git clone https://github.com/Bjarnos/PolyAPI /root/polyapi
cd /root/polyapi
npm install
npx patchright install chrome
```

# 3. PolyAPI Systemd Service

### `/etc/systemd/system/polyapi.service`

```ini
[Unit]
Description=PolyAPI
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/polyapi
ExecStart=/usr/bin/xvfb-run --auto-servernum --server-args="-screen 0 1280x720x24" /usr/bin/node --import ./instrument.mjs production.mjs
Restart=always
RestartSec=5s
Environment=NODE_ENV=production PORT=3000
MemoryMax=2G

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now polyapi
```

# 4. Nginx Setup

```sh
sudo mkdir -p /var/cache/nginx/polytoria_api /var/cache/nginx/polytoria_cdn
sudo chown -R www-data:www-data /var/cache/nginx

sudo mkdir -p /var/www/polyapi-analytics
sudo chown -R www-data:www-data /var/www/polyapi-analytics

sudo htpasswd -c /etc/nginx/.polyapipasswd admin
```

### `/etc/nginx/sites-available/polytoria-proxy.conf`

Paste `./nginx.conf`. Replace `YOURDOMAIN.COM` occurences with your actual domain below and in `./nginx.conf`.

```sh
sudo ln -sf /etc/nginx/sites-available/polytoria-proxy.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo certbot --nginx -d polyapi.YOURDOMAIN.COM -d polycdn.YOURDOMAIN.COM
sudo nginx -t && sudo systemctl reload nginx
```

