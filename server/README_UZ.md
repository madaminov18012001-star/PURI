# PURI buyurtma serveri

Bitta server quyidagilarni beradi:

| Manzil | Kim uçun | Nima qiladi |
|---|---|---|
| `/app/` | Mijoz | Ilova: menyu, savat, Click/Payme/naqd, buyurtma holati, kuryer xaritada |
| `/kassa/` | Kassir / oşxona | Yañi buyurtmalar (ovozli signal), holatni õzgartiriş, kuryer biriktiriş |
| `/kuryer/?t=...` | Kuryer | Manzil, mijoz telefoni, Yandex yõl, "Oldim / Yõlga çiqdim / Yetkazdim", GPS yuboriş |
| `/pay/click/prepare`, `/pay/click/complete` | Click | Tõlovni tekşiriş va tasdiqlaş |
| `/pay/payme` | Payme | Merchant API (JSON-RPC) |

## Buyurtma yõli

1. Mijoz buyurtma beradi. Click yoki Payme tanlasa, tõlov sahifasiga õtadi va keyin ilovaga qaytadi.
2. Kassa panelida buyurtma "Yañi" ustunida çiqadi, ovozli signal beriladi. Tõlov holati ham kõrinadi.
3. Kassir quyidagi tugmalarni bosadi: **Qabul qiliş → Tayyorlaşni boşlaş → Tayyor**. Mijoz ilovasida har bosqiç 4 soniya içida yañilanadi. Tayyor bõliş vaqti ham kõrinadi.
4. Kassir kuryerni biriktiradi va havolani kuryerga yuboradi (Telegram orqali).
5. Kuryer havolani oçadi va "Buyurtmani oldim" tugmasini bosadi. Şundan keyin telefon har ~8 soniyada joylaşuvni yuboradi. Mijoz kuryerni xaritada kõradi. Yetib boriş vaqti kuryer bilan mijoz orasidagi masofadan hisoblanadi.
6. "Yetkazdim" bosilganda mijozda "Yetkazildi" çiqadi. Naqd tõlovda kassir "Pul olindi" tugmasini bosadi.

## Õrnatiş (Toşkentdagi VPS, Ubuntu)

```bash
# 1) Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs nginx
# 2) Kod
git clone https://github.com/madaminov18012001-star/PURI.git /opt/puri && cd /opt/puri/server
cp .env.example .env && nano .env      # STAFF_KEY, PUBLIC_URL va kalitlarni yoziñ
# 3) Xizmat sifatida işga tuşiriş
sudo cp puri.service /etc/systemd/system/ && sudo systemctl enable --now puri
# 4) Domen + HTTPS (GPS va tõlovlar uçun HTTPS majburiy)
sudo cp nginx.conf /etc/nginx/sites-available/puri && sudo ln -s /etc/nginx/sites-available/puri /etc/nginx/sites-enabled/
sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d puri.uz -d www.puri.uz
```

Ma'lumotlar `server/data/puri.db` faylida (SQLite) saqlanadi. Har kuni nusxa olib qõyiñ.

## Click ulaş
Click kabinetidagi servis sozlamalariga quyidagilarni yoziñ:
- Prepare URL: `https://puri.uz/pay/click/prepare`
- Complete URL: `https://puri.uz/pay/click/complete`

Keyin `.env` ga `CLICK_SERVICE_ID`, `CLICK_MERCHANT_ID` va `CLICK_SECRET_KEY` ni kiritiñ.

## Payme ulaş
Payme Business kabinetida kassaniñ "Endpoint URL" maydoniga `https://puri.uz/pay/payme` yoziñ. Hisob maydoni (account) nomi: `order_id`.

Keyin `.env` ga `PAYME_MERCHANT_ID` va `PAYME_KEY` ni kiritiñ. Avval test kalitini va `PAYME_TEST=1` ni işlatiñ. Payme sandbox testlaridan õtgaç, haqiqiy kalitni va `PAYME_TEST=0` ni qõyiñ.

## Mahalliy sinov
```bash
cd server && STAFF_KEY=test node server.js
# http://localhost:8080/app/   http://localhost:8080/kassa/  (kalit: test)
```
GitHub Pages'dagi ilova serversiz işlaydi va faqat namoyiş rejimida bõladi (`app/config.js` bõş). Server işga tuşganda `/app/config.js` serverni avtomatik ulaydi.

## Hozirça çeklovlar
- Kristall: hisob mijoz telefonida saqlanadi. Kurs va sovğalar Timur tomonidan belgilangaç, serverga õtkaziladi.
- Mijoz kirişi SMS kod bilan tasdiqlanmaydi (keyingi bosqiçda Eskiz SMS).
- Xarita OpenStreetMap asosida işlaydi. Xohlasangiz, Yandex Maps kalitiga almaştiriş mumkin.
