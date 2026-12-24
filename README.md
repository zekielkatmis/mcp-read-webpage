# mcp-read-webpage

Headless (penceresiz) ve stealth modda çalışan bir MCP sunucusu. Verilen URL'yi
arka planda ziyaret eder. Sayfanın başlığını ve ana metin içeriğini temiz metin
olarak döndürür. Ekranda tarayıcı penceresi açılmaz.

## Kurulum

1. Bağımlılıkları kurun.

```bash
npm install
```

2. Projeyi derleyin.

```bash
npm run build
```

Derleme çıktısı `dist/index.js` dosyasıdır.

## Tool

**read_webpage**

| Parametre | Tip | Zorunlu | Açıklama |
|-----------|-----|---------|----------|
| `url` | string | Evet | Okunacak sayfanın adresi. Yalnız http ve https okunur. |
| `start_index` | sayı | Hayır | Okumanın başlayacağı karakter. Varsayılan 0. |
| `max_length` | sayı | Hayır | Bir parçadaki en fazla karakter. Varsayılan 40.000. |

Sonuç başlık, son adres, HTTP durumu, uyarılar ve Markdown içerikten oluşur.
Durum 400 veya üstüyse sonuç hata olarak işaretlenir.

İşleyiş:

1. Araç adresi denetler. `file:`, `view-source:` ve `data:` adreslerini reddeder.
2. Chrome `headless: true` modda ve sandbox açık başlar.
3. `image`, `font`, `media`, `stylesheet` kaynakları engellenir.
4. Sayfa `domcontentloaded` ile açılır. Araç en az 1,5 saniye bekler. Ağ meşgulse
   bekleme 5 saniyeye uzar.
5. Araç yönlendirmeleri izler ve son sayfayı okur.
6. Araç ana bölümü seçer. Bölüm sayfanın yarısından azsa sayfanın tamamını alır.
7. Gizli metin, `nav`, `footer`, `iframe` ve betikler çıktıya girmez.
8. İçerik Markdown'a dönüştürülür. Tablolar ve kod blokları korunur, bağlantılar tam
   adrese çevrilir. Görsellerin yalnız alternatif metni kalır.
9. JSON, XML ve düz metin yanıtları değişmeden döner.

### Uzun sayfalar

Uzun sayfa parça parça gelir. Parçanın sonunda sonraki `start_index` değeri yazar.
Devam çağrısı 5 dakika içinde gelirse sayfa yeniden açılmaz.

### Sınırlar

- PDF ve indirme adresleri okunmaz. Araç nedeni bildirir.
- `iframe` içeriği okunmaz.
- Yalnız kaydırınca yüklenen içerik gelmez.
- Harici stil dosyasıyla gizlenen metin çıktıda kalır, çünkü stil dosyaları yüklenmez.
- `localhost` ve yerel ağ adresleri okunur. Aracı paylaşılan bir sunucuda çalıştırmayın.

## Tarayıcı yaşam döngüsü

Chrome tek örnek (singleton) olarak yönetilir. Performans için her istekte yeniden
açılmaz.

- İlk istekte Chrome açılır. Sonraki istekler aynı örneği kullanır.
- Her istek ayrı bir tarayıcı bağlamı açar. Çerezler istekler arasında taşınmaz.
- Aynı anda en fazla 5 sayfa açılır. Diğer istekler sırada bekler.
- Bir okuma en fazla 45 saniye sürer.
- Tarayıcı 60 saniye boşta kalırsa kapanır.
- Tarayıcı beklenmedik şekilde koparsa sonraki istekte yeniden açılır.
- İstemci bağlantıyı kapatınca veya sunucu sonlanınca Chrome da kapanır.

## Ortam değişkenleri

| Değişken | Açıklama |
|----------|----------|
| `PUPPETEER_EXECUTABLE_PATH` | Kullanılacak Chrome dosyasının yolu. |
| `READ_WEBPAGE_IDLE_MS` | Boşta kapatma süresi. Varsayılan 60000. |
| `READ_WEBPAGE_DEADLINE_MS` | Bir okumanın süre sınırı. Varsayılan 45000. |
| `READ_WEBPAGE_NO_SANDBOX` | `1` değeri Chrome sandbox'ını kapatır. Yalnız sandbox desteklemeyen konteynerde kullanın. |

## Test

```bash
npm test
```

Testler `127.0.0.1` üzerinde kendi sayfalarını sunar. Dış siteye bağlanmaz.

## İstemci yapılandırması

Mutlak yolu kendi sisteminize göre düzenleyin.

### Claude Desktop (`claude_desktop_config.json`)

macOS yolu: `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "read-webpage": {
      "command": "node",
      "args": ["/path/to/mcp-read-webpage/dist/index.js"]
    }
  }
}
```

### Cursor (`mcp.json`)

```json
{
  "mcpServers": {
    "read-webpage": {
      "command": "node",
      "args": ["/path/to/mcp-read-webpage/dist/index.js"]
    }
  }
}
```

Yapılandırmayı ekleyin. İstemciyi yeniden başlatın.

## Notlar

- Puppeteer, `npm install` sırasında uyumlu Chrome sürümünü indirir.
- Chrome açılmazsa `npx puppeteer browsers install chrome` komutunu çalıştırın.
- Mevcut bir Chrome kullanmak için `PUPPETEER_EXECUTABLE_PATH` değişkenine yolunu yazın.
