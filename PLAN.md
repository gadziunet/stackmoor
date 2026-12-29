# Plan

Pomysły i plany Stackmoor. Zasady prowadzenia tego pliku są w [CLAUDE.md](CLAUDE.md).

## Pomysły

- Pangolin: „Otwórz aplikację” sam wybiera adres – w sieci lokalnej (przeglądarka po cichu sprawdza lokalny adres panelu, np. panel.local.example.com, ok. 1–2 s, wynik zapamiętany) otwiera adres lokalny, poza domem adres z Pangolina. Tylko lokalna domena po https; Chrome/Edge raz pytają o dostęp do sieci lokalnej. Później może też przekierowanie całego panelu (osobne logowanie) (dodano 2026-12-26)
- Test, który pilnuje, żeby wersja w `package.json` zgadzała się z najnowszym wydaniem (dodano 2026-11-23)

## Do zrobienia

- Logowanie do prywatnych rejestrów obrazów: w Ustawieniach sekcja „Rejestry obrazów” (adres np. ghcr.io lub registry.example.com, użytkownik, token lub hasło widoczne tylko jako maska, przycisk „Sprawdź logowanie”). Token zaszyfrowany w bazie jak klucze DNS; panel przed `docker compose pull`/`up` tworzy własny `config.json` (uprawnienia `600`) i ustawia `DOCKER_CONFIG`, więc `compose.yaml` zostaje bez zmian. Sprawdzanie aktualizacji (`src/registry.js`) też używa tych danych zamiast pomijać prywatne rejestry. Token nigdy w linii poleceń ani w logach; zalecany token tylko do odczytu (np. `read:packages`). Dzięki temu prywatne repo git obsłużymy przez obraz budowany w GitHub Actions (dodano 2026-12-29, do zrobienia 2026-12-29)
- Bezpieczeństwo: poprawki średnie S6, S7, S8 z przeglądu (S1, S2, S5 zrobione w 0.19.2; S3, S4 w 0.19.4; akcje przerywane zamknięciem strony, limit pamięci logów, adres nasłuchu panelu) – szczegóły w [docs/security-26-12-2026.md](docs/security-26-12-2026.md) (dodano 2026-12-26)
- Bezpieczeństwo: poprawki drobne D3, D8, D11–D14 z tego samego przeglądu (D1, D2, D4, D10 zrobione w 0.19.2; D5–D7 w 0.19.3; D9 w 0.19.6) – szczegóły w [docs/security-26-12-2026.md](docs/security-26-12-2026.md) (dodano 2026-12-26)
- Dalsze wzmocnienia: ściślejsze sprawdzanie konfiguracji VPN (WireGuard `.conf`) (z README, 2026-11-23)
- Dalsze wzmocnienia: bezpieczniejszy zapis plików w folderach stacków (z README, 2026-11-23)
- Więcej języków interfejsu (z README, 2026-11-23)
- Szablon Unraid w Community Apps (z README, 2026-11-23)

## W trakcie

## Zrobione

- Bezpieczeństwo: D9 z docs/security-26-12-2026.md – powiadomienia (webhook, ntfy) bez przekierowań i bez pokazywania odpowiedzi, token rejestru tylko przez https z limitem rozmiaru, przekierowania rejestru tylko na https (0.19.6, 2026-12-29)
- Bezpieczeństwo, grupa 2: S3, S4 – osobna sieć stackmoor-tunnel dla Caddy i Newt, port tunelu tylko z niej, prawdziwy adres odwiedzającego przez Pangolina (0.19.4, 2026-12-27)
- Bezpieczeństwo, grupa 2 (część): D5, D6, D7 z docs/security-26-12-2026.md; S3 i S4 osobno, do testu na serwerze (0.19.3, 2026-12-27)
- Bezpieczeństwo, grupa 1: S1, S2, S5, D1, D2, D4, D10 z docs/security-26-12-2026.md (0.19.2, 2026-12-27)
- Pangolin: przycisk „Otwórz aplikację” i karta „Adresy” odświeżają się same od razu po dodaniu lub usunięciu adresu publicznego (0.19.1, 2026-12-26)
- Pangolin: panel otwarty przez adres Pangolina – „Otwórz aplikację” otwiera adres Pangolina aplikacji, a bez niego pokazuje komunikat, że aplikacja nie jest połączona z Pangolinem; w karcie „Adresy” szary napis „Pangolin” i pod nim adres publiczny (0.19.0, 2026-12-26)
- Pangolin: adresy publiczne także dla proxy (również już działających) i dla samego panelu (logowanie Pangolina zawsze włączone), przez port tunelu w Caddy; adres lokalny zostaje bez zmian (0.18.0, 2026-12-26)
- Pangolin: rola Member dodawana sama do nowych adresów publicznych, nowe uprawnienia klucza API w podpowiedzi i dokumentacji (0.17.0, 2026-12-26)
- Zakładka „Zasoby”: CPU, RAM, miejsce na dysku i rozmiar aplikacji oraz „Zwolnij miejsce” (stare obrazy, pamięć budowania, pliki tymczasowe, kosz) (0.16.0, 2026-12-25)
- Node 22 → 26 (LTS) w `Dockerfile` i w testach na GitHubie (0.15.1, 2026-12-25)
- Karty na pulpicie na całą szerokość okna, aktualizacja bibliotek (Express 5, better-sqlite3 13, yaml 2.9), `CHANGELOG.md` (0.15.0, 2026-12-24)
- Wersja w `package.json` poprawiona z 0.4.0 na 0.13.1: lokalne i samodzielnie budowane panele pokazują prawdziwą wersję (2026-11-23)
- Osobna, wewnętrzna sieć Dockera dla Caddy i panelu (0.13.1, 2026-11-12)
- Wzmocnienie bezpieczeństwa: kod instalacyjny, nagłówki tylko od Caddy, asynchroniczne hashowanie haseł, nagłówki bezpieczeństwa, sprawdzane przywracanie, strona ładowania z Caddy (0.13.0, 2026-11-11)
- Wcześniejsze wydania (do 0.12): stacki, domeny lokalne, backupy, kreator, aktualizacje, VPN, nowy wygląd, proxy, automatyczne aktualizacje, powiadomienia, Pangolin. Pełna lista jest w README w sekcji „Plan” (przed 2026-11-11)

## Odrzucone
