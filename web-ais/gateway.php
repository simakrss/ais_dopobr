<?php

declare(strict_types=1);

const AIS_GATEWAY_MAX_REQUEST_BYTES = 42 * 1024 * 1024;
const AIS_GATEWAY_TIMEOUT_SECONDS = 760;
const AIS_GATEWAY_JOB_TTL_SECONDS = 3600;
const AIS_TUNNEL_CONNECT_TIMEOUT_SECONDS = 5;
const AIS_TUNNEL_RUNTIME_MAX_AGE_SECONDS = 8 * 60 * 60;
const AIS_TUNNEL_RUNTIME_CLOCK_SKEW_SECONDS = 5 * 60;
const AIS_DOCUMENT_PREVIEW_AFFINITY_TTL_SECONDS = 12 * 60 * 60;
const AIS_DOCUMENT_PREVIEW_AFFINITY_MAX_TOKENS = 8;

final class GatewayTunnelUnavailableException extends RuntimeException
{
}

$authLibraryCandidates = [
    dirname(__DIR__, 2) . '/lms-runtime/app/auth-lib.php',
    __DIR__ . '/auth-lib.php',
];
$authLibrary = null;
foreach ($authLibraryCandidates as $candidate) {
    if (is_file($candidate)) {
        $authLibrary = $candidate;
        break;
    }
}
if ($authLibrary === null) {
    http_response_code(500);
    exit('Authentication service is unavailable.');
}
require_once $authLibrary;

$auditLibraryCandidates = [
    dirname(__DIR__, 2) . '/lms-runtime/app/audit-lib.php',
    __DIR__ . '/audit-lib.php',
];
$auditLibrary = null;
foreach ($auditLibraryCandidates as $candidate) {
    if (is_file($candidate)) {
        $auditLibrary = $candidate;
        break;
    }
}
if ($auditLibrary === null) {
    http_response_code(500);
    exit('Audit service is unavailable.');
}
require_once $auditLibrary;

$demoModeSettingsLibrary = __DIR__ . '/demo-mode-settings.php';
if (!is_file($demoModeSettingsLibrary)) {
    http_response_code(500);
    exit('Database demo mode service is unavailable.');
}
require_once $demoModeSettingsLibrary;

function gateway_json(int $status, array $payload): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function gateway_fail(int $status, string $message): void
{
    gateway_json($status, ['error' => $message]);
}

function gateway_database_demo_mode_enabled(): bool
{
    return ais_database_demo_mode_enabled();
}

function gateway_database_demo_public_user(array $user): array
{
    if (!gateway_database_demo_mode_enabled()) {
        return $user;
    }
    $user['id'] = 'demo-user';
    $user['login'] = 'demo';
    $user['name'] = (($user['role'] ?? '') === 'admin')
        ? 'Демо-администратор'
        : 'Демо-пользователь';
    $user['email'] = '';
    $user['phone'] = '';
    $user['employeeId'] = '';
    return $user;
}

function gateway_database_demo_mode_fail(): void
{
    gateway_json(403, [
        'error' => 'Действие недоступно: включён деморежим базы.',
        'code' => 'DEMO_MODE_READ_ONLY',
        'demoModeEnabled' => true,
    ]);
}

function gateway_database_demo_mode_clear_http_cache(): void
{
    if (gateway_database_demo_mode_enabled()) {
        header('Clear-Site-Data: "cache"');
    }
}

function gateway_request_headers(): array
{
    $source = function_exists('getallheaders') ? getallheaders() : [];
    $headers = [];
    foreach ($source as $name => $value) {
        $headers[strtolower((string) $name)] = (string) $value;
    }
    $headers['host'] = (string) ($_SERVER['HTTP_HOST'] ?? $headers['host'] ?? 'localhost');
    return $headers;
}

function gateway_request_path(): string
{
    $requestUri = (string) ($_SERVER['REQUEST_URI'] ?? '');
    $path = (string) parse_url($requestUri, PHP_URL_PATH);
    $scriptDirectory = str_replace('\\', '/', dirname((string) ($_SERVER['SCRIPT_NAME'] ?? '/')));
    $scriptDirectory = $scriptDirectory === '/' ? '' : rtrim($scriptDirectory, '/');
    if ($scriptDirectory !== '' && str_starts_with($path, $scriptDirectory . '/')) {
        $path = substr($path, strlen($scriptDirectory));
    }
    return $path === '' ? '/' : $path;
}

function gateway_api_url(): string
{
    $requestUri = (string) ($_SERVER['REQUEST_URI'] ?? '');
    $path = gateway_request_path();
    $query = (string) parse_url($requestUri, PHP_URL_QUERY);
    if (!preg_match('#^/api(?:/|$)#', $path)) {
        gateway_fail(404, 'Not found');
    }
    return $path . ($query !== '' ? '?' . $query : '');
}

function gateway_public_app_url(): string
{
    $forwardedProto = strtolower(trim(explode(',', (string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? ''))[0]));
    $httpsEnabled = !empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off';
    $scheme = $httpsEnabled || $forwardedProto === 'https' ? 'https' : 'http';
    $host = trim((string) ($_SERVER['HTTP_HOST'] ?? ''));
    if ($host === '' || preg_match('/[^A-Za-z0-9.\-:\[\]]/', $host)) {
        throw new RuntimeException('Не удалось определить адрес системы для письма подтверждения.');
    }
    return $scheme . '://' . $host . ais_auth_base_path();
}

function gateway_temp_file(string $prefix): string
{
    $path = tempnam(sys_get_temp_dir(), $prefix);
    if ($path === false) {
        throw new RuntimeException('Не удалось создать временный файл серверного запроса.');
    }
    return $path;
}

// Tickets contain only session-bound digests, a capacity flag and a heartbeat.
// The original body stays in the initiating tab until its turn, outside PHP/Node.
function gateway_queue_id(array $headers, string $generation): string
{
    if (empty($headers['x-ais-user-id']) || empty($headers['x-ais-session-id'])
        || !preg_match('/^[a-zA-Z0-9_-]{16,100}$/D', $generation)) return '';
    return hash('sha256', $headers['x-ais-session-id'] . "\0" . $headers['x-ais-user-id'] . "\0" . $generation);
}

function gateway_queue_change(string $data, callable $change)
{
    $path = $data . '/lms-document-waiting.json';
    $lock = @fopen($path . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX)) throw new RuntimeException('Не удалось открыть список ожидания.');
    try {
        $raw = is_file($path) ? file_get_contents($path) : '[]';
        $queue = json_decode((string) $raw, true, 5, JSON_THROW_ON_ERROR);
        // Renew on polls. A closed tab cannot pin the front of the queue indefinitely.
        $now = time();
        $queue = array_filter($queue, fn($item) => $item['seen'] > $now - 120);
        $result = $change($queue, $now);
        $updated = json_encode($queue, JSON_THROW_ON_ERROR);
        if ($updated !== $raw) {
            $tmp = $path . '.tmp';
            if (file_put_contents($tmp, $updated) !== strlen($updated) || !rename($tmp, $path)) {
                throw new RuntimeException('Не удалось обновить список ожидания.');
            }
        }
        return $result;
    } finally { fclose($lock); }
}

function gateway_queue_forget(string $data, string $key): bool
{
    return gateway_queue_change($data, static function (&$queue) use ($key) {
        if (!isset($queue[$key])) return false;
        unset($queue[$key]);
        return true;
    });
}

function gateway_document_capacity(): bool
{
    // Timeweb counts threads too. Leave room for Node, the relay and control requests.
    if (!function_exists('fileowner')) return true;
    $uid = @fileowner('/proc/self');
    $used = 0;
    // A restricted PHP open_basedir may hide procfs. The child checks the
    // real account limit again before replacing itself with Node.
    if ($uid === false || !function_exists('glob')) return true;
    foreach (@glob('/proc/[0-9]*', GLOB_ONLYDIR) ?: [] as $pid) {
        if (@fileowner($pid) !== $uid) continue;
        $used += count(@glob($pid . '/task/[0-9]*', GLOB_ONLYDIR) ?: []);
        if ($used > 40 - 12) return false;
    }
    return true;
}

function gateway_queue_response(string $state, int $position = 0): array
{
    $waiting = $state === 'waiting';
    return [
        'status' => $waiting ? 202 : 200,
        'headers' => ['Content-Type' => 'application/json; charset=utf-8', 'Cache-Control' => 'no-store',
            'X-AIS-Document-Queue' => $state, 'Retry-After' => (string) min(20, 6 + max(0, $position - 1) * 2)],
        'body' => json_encode(['state' => $state, 'position' => $position]),
    ];
}

// Finalizing a previously converted preview and pure DOCX saves do not
// need a PDF worker. They still share the same exclusive generation slot.
function gateway_queue_position(array $queue, string $key): int
{
    $position = 1;
    foreach ($queue as $id => $entry) {
        if ($id === $key) return $position;
        if ($entry['pdf'] === $queue[$key]['pdf']) $position++;
    }
    return 0;
}

// Only the first live ticket may probe the relay, outside the queue lock.
// $request === null is a small status poll. Only a full request can take the slot.
function gateway_document_admit(string $data, string $key, ?array $request, &$slot,
    ?callable $capacity = null, ?callable $probe = null): ?array
{
    $capacity ??= 'gateway_document_capacity';
    $probe ??= 'gateway_document_relay_health';
    $entry = gateway_queue_change($data, static function (&$queue, $now) use ($key, $request) {
        if (!isset($queue[$key])) {
            if (!$request) return null;
            if (count($queue) >= 64) throw new RuntimeException('Список ожидания заполнен. Повторите позже.');
            $queue[$key] = $request;
        } elseif ($request && $queue[$key]['digest'] !== $request['digest']) {
            throw new RuntimeException('Параметры документа изменились.', 409);
        }
        $queue[$key]['seen'] = $now;
        return $queue[$key] + ['position' => gateway_queue_position($queue, $key)];
    });
    if (!$entry) return gateway_queue_response('expired');
    $waiting = gateway_queue_response('waiting', $entry['position']);
    if ($entry['position'] !== 1) return $waiting;
    $gate = @fopen($data . '/lms-document-generation.lock', 'c');
    if (!$gate) throw new RuntimeException('Не удалось открыть очередь формирования документа.');
    try {
        if (!flock($gate, LOCK_EX | LOCK_NB) || !$capacity()) return $waiting;
        if ($entry['pdf'] && ($entry['verified'] ?? 0) < time() - 4) {
            $health = $probe();
            if (empty($health['ok']) || ($health['pdf'] ?? 0) < 1) return $waiting;
        }
        if (!$request) {
            gateway_queue_change($data, static function (&$queue, $now) use ($key) {
                if (isset($queue[$key])) $queue[$key]['verified'] = $now;
            });
            return gateway_queue_response('ready');
        }
        if (!$capacity()) return $waiting;
        // Recheck identity after the probe. Cancellation or an earlier deferred
        // job may have changed the front of the queue while the network was busy.
        $taken = gateway_queue_change($data, static function (&$queue) use ($key, $request) {
            if (!isset($queue[$key]) || gateway_queue_position($queue, $key) !== 1 || $queue[$key]['digest'] !== $request['digest']) return false;
            unset($queue[$key]);
            return true;
        });
        if (!$taken) return $waiting;
        $slot = $gate;
        return null;
    } finally {
        if ($slot !== $gate) fclose($gate);
    }
}

function gateway_queue_restore(string $data, string $key, array $request): array
{
    gateway_queue_change($data, static function (&$queue, $now) use ($key, $request) {
        $queue = [$key => $request + ['seen' => $now]] + $queue;
    });
    return gateway_queue_response('waiting', 1);
}

function gateway_document_busy(): array
{
    return ['status' => 429, 'headers' => ['Content-Type' => 'application/json', 'Retry-After' => '6'],
        'body' => json_encode(['error' => 'Очередь занята. Обновите страницу для автоматического ожидания.'])];
}

// The launcher occupies the very same PID as Node. PHP on shared hosting may
// not see /proc. Never infer free capacity from a missing or empty scan.
function gateway_document_command(array $command): array
{
    $launcher = <<<'PY'
import os, resource, sys
limit = resource.getrlimit(resource.RLIMIT_NPROC)[0]
limit = min(limit, 40) if limit >= 0 else 40
tasks = 0
for pid in os.listdir('/proc'):
    if not pid.isdigit():
        continue
    path = '/proc/' + pid
    try:
        if os.stat(path).st_uid == os.getuid():
            tasks += len(os.listdir(path + '/task'))
    except OSError:
        continue
# The background worker can wait for more headroom than an interactive call.
minimum = 16 if sys.argv[-1] == '--pdf-inbox' else 11
if not tasks or limit - tasks < minimum:
    sys.exit(75)
os.execv(sys.argv[1], sys.argv[1:])
PY;
    return array_merge(['/usr/bin/python3', '-IB', '-c', $launcher], $command);
}

function gateway_inbox_deferred(string $stage, int $delay = 60, int $status = 0): array
{
    return ['status' => 202, 'headers' => [
        'X-AIS-PDF-Deferred' => '1', 'X-AIS-PDF-Stage' => $stage,
        'X-AIS-PDF-HTTP' => (string)$status, 'Retry-After' => (string)$delay,
    ], 'body' => ''];
}

// A prefixed request is deliberately not valid JSON for an old server-cli.js.
// Only the new CLI can dispatch it, and it must remove it before entering route().
// An unchanged ticket after the process has exited proves no document was started.
function gateway_unstarted_pdf(string $path, string $ticket, array $process): ?array
{
    clearstatcache(true, $path);
    if (!str_starts_with($ticket, "AIS-PDF-INBOX-1\n") || !is_file($path)
        || !hash_equals($ticket, (string)@file_get_contents($path))) return null;
    $exit = (int)($process['exitcode'] ?? -1);
    $response = gateway_inbox_deferred($exit === 75 ? 'capacity' : 'node-start');
    $response['headers']['X-AIS-PDF-Exit'] = (string)$exit;
    $response['headers']['X-AIS-PDF-Signal'] = (string)($process['termsig'] ?? 0);
    return $response;
}

function gateway_run_node(string $url, string $method, array $headers, string $body, $inboxSlot = null): array
{
    $runtimeRoot = dirname(__DIR__, 2) . '/lms-runtime';
    $node = $runtimeRoot . '/node/bin/node';
    $worker = $runtimeRoot . '/app/server-cli.js';
    if (!is_file($node) || !is_executable($node) || !is_file($worker)) {
        throw new RuntimeException('Серверный runtime не установлен.');
    }

    $routePath = parse_url($url, PHP_URL_PATH);
    $generation = $method === 'POST' && in_array($routePath, [
        '/api/contracts/student-document',
        '/api/contracts/student-document-preview/finalize',
    ], true);
    // One long generation per hosting account. Cancellation and editor control
    // must always be able to run independently of the generation slot.
    $slot = null;
    $key = '';
    $data = $runtimeRoot . '/data';
    unset($headers['x-ais-pdf-defer']);
    if (!is_resource($inboxSlot)) unset($headers['x-ais-pdf-next']);
    if (is_resource($inboxSlot)) {
        // Only the in-process PDF worker can lend the already locked handle.
        if (!$generation || $routePath !== '/api/contracts/student-document') throw new LogicException('Неверный маршрут PDF.');
        $headers['x-ais-pdf-defer'] = '1';
    } elseif ($generation) {
        if (($headers['x-ais-document-queue'] ?? '') === '1') {
            $key = gateway_queue_id($headers, (string) ($headers['x-document-generation-id'] ?? ''));
        }
        if ($key !== '') {
            $payload = json_decode($body, true);
            $pdf = $routePath === '/api/contracts/student-document' && (!empty($payload['previewOnly'])
                || strtolower(trim((string) ($payload['outputFormat'] ?? ''))) !== 'docx');
            unset($payload);
            $request = ['digest' => hash('sha256', $routePath . "\0" . $body), 'pdf' => $pdf];
            $answer = gateway_document_admit($data, $key, $request, $slot);
            if ($answer !== null) return $answer;
            if ($pdf) $headers['x-ais-pdf-defer'] = '1';
        } else {
            // Legacy callers do not implement ticket polling.
            $slot = @fopen($data . '/lms-document-generation.lock', 'c');
            if (!$slot) throw new RuntimeException('Не удалось открыть очередь формирования документа.');
            if (!flock($slot, LOCK_EX | LOCK_NB)) {
                fclose($slot);
                return gateway_document_busy();
            }
        }
    }
    $requestPath = gateway_temp_file('ais-req-');
    $requestBodyPath = gateway_temp_file('ais-in-');
    $responsePath = gateway_temp_file('ais-res-');
    $responseBodyPath = gateway_temp_file('ais-out-');
    $stdoutPath = gateway_temp_file('ais-stdout-');
    $stderrPath = gateway_temp_file('ais-stderr-');
    $paths = [$requestPath, $requestBodyPath, $responsePath, $responseBodyPath, $stdoutPath, $stderrPath];
    $internalGatewaySecret = ais_database_demo_mode_id_secret();
    $headers['x-ais-gateway-token'] = $internalGatewaySecret;

    try {
        $ticket = (is_resource($inboxSlot) ? "AIS-PDF-INBOX-1\n" : '') . json_encode([
            'method' => $method,
            'url' => $url,
            'headers' => $headers,
        ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        if (file_put_contents($requestPath, $ticket, LOCK_EX) !== strlen($ticket)
            || file_put_contents($requestBodyPath, $body, LOCK_EX) !== strlen($body)) {
            if (is_resource($inboxSlot)) return gateway_inbox_deferred('spawn');
            throw new RuntimeException('Не удалось подготовить запрос.');
        }

        $command = [$node, $worker, $requestPath, $requestBodyPath, $responsePath, $responseBodyPath];
        if (is_resource($inboxSlot)) $command[] = '--pdf-inbox';
        if ($generation) $command = gateway_document_command($command);
        $descriptors = [
            0 => ['pipe', 'r'],
            1 => ['file', $stdoutPath, 'ab'],
            2 => ['file', $stderrPath, 'ab'],
        ];
        putenv('AIS_APP_ROOT=' . __DIR__);
        putenv('AIS_DATABASE_DEMO_MODE_PATH=' . ais_database_demo_mode_flag_path());
        putenv('AIS_DATABASE_DEMO_ID_SECRET=' . $internalGatewaySecret);
        putenv('AIS_GATEWAY_SHARED_SECRET=' . $internalGatewaySecret);
        putenv('AIS_TRUST_GATEWAY=1');
        putenv('AIS_OCR_CLI=1');
        $pool = $generation || in_array($routePath, ['/api/health', '/api/local-document-services/health'], true) ? 1 : 2;
        $oldUvPool = getenv('UV_THREADPOOL_SIZE');
        $oldNodeOptions = getenv('NODE_OPTIONS');
        putenv('UV_THREADPOOL_SIZE=' . $pool);
        putenv('NODE_OPTIONS=' . trim((string)$oldNodeOptions . ' --v8-pool-size=' . $pool));
        try {
            $process = proc_open($command, $descriptors, $pipes, __DIR__, null, ['bypass_shell' => true]);
        } finally {
            putenv($oldUvPool === false ? 'UV_THREADPOOL_SIZE' : 'UV_THREADPOOL_SIZE=' . $oldUvPool);
            putenv($oldNodeOptions === false ? 'NODE_OPTIONS' : 'NODE_OPTIONS=' . $oldNodeOptions);
        }
        if (!is_resource($process)) {
            if (is_resource($inboxSlot)) return gateway_inbox_deferred('spawn');
            throw new RuntimeException('Не удалось запустить серверную обработку запроса.');
        }
        fclose($pipes[0]);

        $deadline = microtime(true) + AIS_GATEWAY_TIMEOUT_SECONDS;
        do {
            $processStatus = proc_get_status($process);
            if (!$processStatus['running']) {
                break;
            }
            if (microtime(true) >= $deadline) {
                proc_terminate($process, 9);
                throw new RuntimeException('Серверная операция превысила допустимое время выполнения.');
            }
            usleep(50000);
        } while (true);
        proc_close($process);

        $metadataText = is_file($responsePath) ? file_get_contents($responsePath) : false;
        $metadata = $metadataText === false ? null : json_decode($metadataText, true);
        if (is_resource($inboxSlot)) {
            $unstarted = gateway_unstarted_pdf($requestPath, $ticket, $processStatus);
            if ($unstarted !== null) return $unstarted;
        }
        if ($generation && ((!is_resource($inboxSlot) && $processStatus['exitcode'] === 75 && !$metadataText)
            || (($metadata['status'] ?? 0) === 202 && gateway_response_header($metadata, 'X-AIS-PDF-Deferred') === '1'))) {
            if (is_resource($inboxSlot)) {
                return gateway_inbox_deferred(gateway_response_header($metadata, 'X-AIS-PDF-Stage') ?: 'relay',
                    (int)gateway_response_header($metadata, 'Retry-After'), (int)gateway_response_header($metadata, 'X-AIS-PDF-HTTP'));
            }
            return $key !== '' ? gateway_queue_restore($data, $key, $request) : gateway_document_busy();
        }
        if (!is_array($metadata) || !isset($metadata['status'])) {
            $details = trim((string) @file_get_contents($stderrPath));
            if (is_resource($inboxSlot)) {
                // Ticket consumed: even a startup-looking error could follow a save.
                return ['status' => 500, 'headers' => ['X-AIS-PDF-Stage' => 'no-response',
                    'X-AIS-PDF-Exit' => (string)($processStatus['exitcode'] ?? -1),
                    'X-AIS-PDF-Signal' => (string)($processStatus['termsig'] ?? 0)],
                    'body' => json_encode(['error' => 'Нет подтверждения обработки. Проверьте раздел «Мои PDF».'])];
            }
            throw new RuntimeException(
                'Серверная обработка не вернула ответ.'
                . ($details !== '' ? ' ' . mb_substr($details, 0, 800, 'UTF-8') : '')
            );
        }
        return [
            'status' => (int) $metadata['status'],
            'headers' => is_array($metadata['headers'] ?? null) ? $metadata['headers'] : [],
            'body' => (string) @file_get_contents($responseBodyPath),
        ];
    } finally {
        if (is_resource($slot)) fclose($slot);
        foreach ($paths as $path) {
            if (is_file($path)) {
                @unlink($path);
            }
        }
    }
}

function gateway_jobs_directory(): string
{
    $directory = __DIR__ . '/storage/jobs';
    if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('Не удалось подготовить хранилище серверных задач.');
    }
    return $directory;
}

function gateway_cleanup_jobs(): void
{
    $directory = gateway_jobs_directory();
    $expiresBefore = time() - AIS_GATEWAY_JOB_TTL_SECONDS;
    foreach (glob($directory . '/*') ?: [] as $path) {
        if (is_file($path) && filemtime($path) < $expiresBefore) {
            @unlink($path);
        }
    }
}

function gateway_job_id(): string
{
    return bin2hex(random_bytes(18));
}

function gateway_job_paths(string $id): array
{
    if (!preg_match('/^[a-f0-9]{36}$/', $id)) {
        gateway_fail(404, 'Серверная задача не найдена.');
    }
    $base = gateway_jobs_directory() . '/' . $id;
    return ['meta' => $base . '.json', 'body' => $base . '.body'];
}

function gateway_read_job(string $id): array
{
    $paths = gateway_job_paths($id);
    $text = is_file($paths['meta']) ? file_get_contents($paths['meta']) : false;
    $job = $text === false ? null : json_decode($text, true);
    if (!is_array($job)) {
        gateway_fail(404, 'Серверная задача не найдена или срок ее хранения истек.');
    }
    return [$job, $paths];
}

function gateway_public_job(array $job): array
{
    return [
        'id' => $job['id'],
        'status' => $job['status'],
        'stage' => $job['status'] === 'completed' ? 'complete' : 'error',
        'message' => $job['message'],
        'progress' => $job['status'] === 'completed' ? 100 : 0,
        'error' => $job['error'] ?? '',
        'createdAt' => $job['createdAt'],
        'updatedAt' => $job['updatedAt'],
    ];
}

function gateway_public_ocr_job(array $job): array
{
    return [
        'jobId' => $job['id'],
        'status' => $job['status'],
        'stage' => $job['status'] === 'completed'
            ? 'Распознавание завершено'
            : 'Распознавание не выполнено',
        'progress' => $job['status'] === 'completed' ? 100 : 0,
        'source' => 'webdav',
        'sourceLabel' => 'Яндекс-Диск',
        'startedAt' => $job['createdAt'],
        'completedAt' => $job['updatedAt'],
        'elapsedMs' => (int) ($job['durationMs'] ?? 0),
        'processedFiles' => (int) ($job['processedFiles'] ?? 0),
        'totalFiles' => (int) ($job['totalFiles'] ?? 0),
        'error' => $job['error'] ?? '',
    ];
}

function gateway_store_completed_job(string $kind, array $nodeResponse, string $ownerId): array
{
    $id = gateway_job_id();
    $paths = gateway_job_paths($id);
    $success = $nodeResponse['status'] >= 200 && $nodeResponse['status'] < 300;
    $error = '';
    if (!$success) {
        $payload = json_decode($nodeResponse['body'], true);
        $error = is_array($payload) ? (string) ($payload['error'] ?? '') : '';
        if ($error === '') {
            $error = 'Серверная операция завершилась с ошибкой.';
        }
    }
    $resultPayload = $success && $kind === 'ocr'
        ? json_decode((string) $nodeResponse['body'], true)
        : null;
    $now = gmdate('c');
    $job = [
        'id' => $id,
        'kind' => $kind,
        'ownerId' => $ownerId,
        'status' => $success ? 'completed' : 'failed',
        'message' => $success
            ? match ($kind) {
                'import' => 'Импорт завершен',
                'ocr' => 'Распознавание завершено',
                default => 'Синхронизация завершена',
            }
            : $error,
        'error' => $error,
        'createdAt' => $now,
        'updatedAt' => $now,
        'resultStatus' => $nodeResponse['status'],
        'resultHeaders' => $nodeResponse['headers'],
        'durationMs' => is_array($resultPayload) ? (int) ($resultPayload['durationMs'] ?? 0) : 0,
        'processedFiles' => is_array($resultPayload) ? (int) ($resultPayload['processedCount'] ?? 0) : 0,
        'totalFiles' => is_array($resultPayload)
            ? (int) (($resultPayload['processedCount'] ?? 0) + ($resultPayload['failedCount'] ?? 0))
            : 0,
    ];
    file_put_contents($paths['body'], $nodeResponse['body'], LOCK_EX);
    file_put_contents(
        $paths['meta'],
        json_encode($job, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        LOCK_EX
    );
    return $job;
}

function gateway_require_user(): array
{
    $user = ais_auth_current_user();
    if (
        $user !== null
        && (string) ($user['authSource'] ?? '') === 'employee'
        && !gateway_database_demo_mode_enabled()
    ) {
        $todayKey = gateway_moscow_calendar_date_key();
        $checkedDate = (string) ($_SESSION['ais_employee_contract_checked_date'] ?? '');
        if ($checkedDate !== $todayKey) {
            try {
                gateway_sync_employee_auth_users();
            } catch (Throwable $error) {
                error_log('Employee contract access check failed: ' . $error->getMessage());
                gateway_fail(503, 'Не удалось проверить срок договора сотрудника. Повторите запрос.');
            }
            $_SESSION['ais_employee_contract_checked_date'] = $todayKey;
            $user = ais_auth_current_user();
        }
    }
    if ($user === null) {
        gateway_fail(401, 'Требуется вход в систему.');
    }
    try {
        return gateway_resolve_shared_auth_user($user);
    } catch (Throwable $error) {
        error_log('Shared role check failed: ' . $error->getMessage());
        gateway_fail(503, 'Не удалось проверить общую роль пользователя. Повторите запрос.');
    }
}

function gateway_require_admin(array $user): void
{
    if ((string) ($user['role'] ?? '') !== 'admin') {
        gateway_fail(403, 'Раздел доступен только администратору.');
    }
}

function gateway_verify_admin_password(array $user, string $password): void
{
    if ($password === '') {
        gateway_fail(400, 'Для выключения деморежима введите текущий пароль администратора.');
    }
    $userId = (string) ($user['id'] ?? '');
    $login = ais_auth_normalize_login((string) ($user['login'] ?? ''));
    foreach (ais_auth_load_users() as $storedUser) {
        $sameUser = (string) ($storedUser['id'] ?? '') === $userId
            || ais_auth_normalize_login((string) ($storedUser['login'] ?? '')) === $login;
        if ($sameUser && ais_auth_verify_password($password, (string) ($storedUser['passwordHash'] ?? ''))) {
            return;
        }
    }
    usleep(250000);
    gateway_fail(403, 'Текущий пароль администратора указан неверно.');
}

function gateway_contract_calendar_date_key(mixed $value): string
{
    $text = trim((string) $value);
    if ($text === '') {
        return '';
    }
    $year = 0;
    $month = 0;
    $day = 0;
    if (preg_match('/^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/u', $text, $match)) {
        $year = (int) $match[1];
        $month = (int) $match[2];
        $day = (int) $match[3];
    } elseif (preg_match('/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u', $text, $match)) {
        $year = (int) $match[3];
        $month = (int) $match[2];
        $day = (int) $match[1];
    }
    if ($year < 1900 || !checkdate($month, $day, $year)) {
        return '';
    }
    return sprintf('%04d-%02d-%02d', $year, $month, $day);
}

function gateway_moscow_calendar_date_key(): string
{
    return (new DateTimeImmutable('now', new DateTimeZone('Europe/Moscow')))->format('Y-m-d');
}

function gateway_employee_contract_section_text(array $employee): string
{
    $section = trim((string) ($employee['section'] ?? ''));
    if ($section === '') {
        $section = trim((string) ($employee['status'] ?? ''));
    }
    return mb_strtolower($section, 'UTF-8');
}

function gateway_employee_contract_past_end_date(array $employee, ?string $todayKey = null): bool
{
    $section = gateway_employee_contract_section_text($employee);
    if (
        str_contains($section, 'партнер')
        || str_contains($section, 'партнёр')
        || str_contains($section, 'истек')
    ) {
        return false;
    }
    $endDateKey = gateway_contract_calendar_date_key($employee['endDate'] ?? '');
    $comparisonDateKey = gateway_contract_calendar_date_key($todayKey ?? gateway_moscow_calendar_date_key());
    return $endDateKey !== '' && $comparisonDateKey !== '' && $endDateKey < $comparisonDateKey;
}

function gateway_normalize_employee_contract_expiration(
    array $employee,
    ?string $todayKey = null
): array {
    if (!gateway_employee_contract_past_end_date($employee, $todayKey)) {
        return $employee;
    }
    $employee['section'] = 'ИСТЕКШИЕ ДОГОВОРА';
    $employee['status'] = 'Истек';
    return $employee;
}

function gateway_normalize_employee_contract_expiration_rows(
    array $rows,
    ?string $todayKey = null
): array {
    return array_values(array_map(
        static fn (mixed $row): mixed => is_array($row)
            ? gateway_normalize_employee_contract_expiration($row, $todayKey)
            : $row,
        $rows
    ));
}

function gateway_partner_record_rank(array $employee): int
{
    $employee = gateway_normalize_employee_contract_expiration($employee);
    $section = gateway_employee_contract_section_text($employee);
    $sectionScore = str_contains($section, 'действующ') || $section === 'действует'
        ? 3000000000
        : (str_contains($section, 'партнер') || str_contains($section, 'партнёр')
            ? 2000000000
            : 1000000000);
    $date = trim((string) ($employee['endDate'] ?? $employee['contractDate'] ?? ''));
    $timestamp = $date !== '' ? strtotime($date) : false;
    return $sectionScore + ($timestamp === false ? 0 : (int) floor($timestamp / 86400));
}

function gateway_compare_partner_records(array $left, array $right): int
{
    $rank = gateway_partner_record_rank($right) <=> gateway_partner_record_rank($left);
    if ($rank !== 0) {
        return $rank;
    }
    $contract = strnatcasecmp(
        (string) ($right['contractNo'] ?? ''),
        (string) ($left['contractNo'] ?? '')
    );
    return $contract !== 0
        ? $contract
        : strcmp((string) ($right['id'] ?? ''), (string) ($left['id'] ?? ''));
}

function gateway_employee_auth_access(array $employee): array
{
    if (gateway_employee_contract_past_end_date($employee)) {
        return ['role' => 'partner', 'status' => 'blocked'];
    }
    $section = gateway_employee_contract_section_text($employee);
    if (str_contains($section, 'действующ') || $section === 'действует') {
        return ['role' => 'manager', 'status' => 'active'];
    }
    if (str_contains($section, 'партнер') || str_contains($section, 'партнёр')) {
        return ['role' => 'partner', 'status' => 'active'];
    }
    return ['role' => 'partner', 'status' => 'blocked'];
}

function gateway_normalize_employee_auth_record(array $employee): ?array
{
    $employee = gateway_normalize_employee_contract_expiration($employee);
    $name = mb_substr(trim((string) ($employee['name'] ?? '')), 0, 120, 'UTF-8');
    $password = (string) ($employee['password'] ?? '');
    try {
        $login = ais_auth_validate_login((string) ($employee['login'] ?? ''));
    } catch (Throwable) {
        return null;
    }
    if ($name === '' || $password === '') {
        return null;
    }
    $employeeId = trim((string) ($employee['id'] ?? ''));
    if ($employeeId === '') {
        $employeeId = substr(hash(
            'sha256',
            $login . "\0" . (string) ($employee['contractNo'] ?? '') . "\0" . $name
        ), 0, 24);
    }
    try {
        $email = ais_auth_validate_email((string) ($employee['email'] ?? ''));
    } catch (Throwable) {
        $email = '';
    }
    try {
        $phone = ais_auth_validate_phone((string) ($employee['phone'] ?? ''));
    } catch (Throwable) {
        $phone = '';
    }
    return [
        ...$employee,
        'id' => $employeeId,
        'login' => $login,
        'name' => $name,
        'password' => $password,
        'email' => $email,
        'phone' => $phone,
        'access' => gateway_employee_auth_access($employee),
    ];
}

function gateway_build_employee_auth_directory(array $contracts): array
{
    $groups = [];
    $skipped = 0;
    foreach ($contracts as $source) {
        if (!is_array($source)) {
            $skipped++;
            continue;
        }
        $employee = gateway_normalize_employee_auth_record($source);
        if ($employee === null) {
            $skipped++;
            continue;
        }
        $groups[$employee['login']][] = $employee;
    }
    $employees = [];
    $duplicatesCollapsed = 0;
    foreach ($groups as $rows) {
        usort($rows, 'gateway_compare_partner_records');
        $duplicatesCollapsed += max(0, count($rows) - 1);
        $employees[] = $rows[0];
    }
    usort($employees, static fn (array $left, array $right): int =>
        strnatcasecmp((string) ($left['name'] ?? ''), (string) ($right['name'] ?? ''))
    );
    return [
        'employees' => $employees,
        'skipped' => $skipped,
        'duplicatesCollapsed' => $duplicatesCollapsed,
    ];
}

function gateway_public_auth_employee(array $employee): array
{
    return [
        'id' => (string) ($employee['id'] ?? ''),
        'login' => (string) ($employee['login'] ?? ''),
        'name' => (string) ($employee['name'] ?? ''),
        'email' => (string) ($employee['email'] ?? ''),
        'phone' => (string) ($employee['phone'] ?? ''),
        'section' => (string) ($employee['section'] ?? $employee['status'] ?? ''),
        'defaultRole' => 'partner',
        'defaultStatus' => (string) ($employee['access']['status'] ?? 'blocked'),
    ];
}

function gateway_employee_credential_fingerprint(array $employee): string
{
    return hash_hmac(
        'sha256',
        ais_auth_normalize_login((string) ($employee['login'] ?? ''))
            . "\0" . (string) ($employee['password'] ?? ''),
        ais_database_demo_mode_id_secret()
    );
}

function gateway_is_list(array $values): bool
{
    $index = 0;
    foreach ($values as $key => $_) {
        if ($key !== $index) return false;
        ++$index;
    }
    return true;
}

function gateway_validate_interface_layout(mixed $changes): array
{
    $invalid = static function (): never { throw new RuntimeException('Некорректные настройки компоновки интерфейса.', 400); };
    if (!is_array($changes) || count($changes) > 4000) $invalid();
    foreach ($changes as $key => $value) {
        if (!is_string($key) || !preg_match('/^(nav|dashboard|startView|tabs:[\w-]{1,80}|table:students:showGroups|table:[\w-]{1,80}:(order|pageSize|collapsedGroups|expandedGroups|width:[\w-]{1,80}))$/D', $key)
            || array_intersect(explode(':', $key), ['__proto__', 'constructor', 'prototype'])) $invalid();
        if ($value === null) continue;
        if ($key === 'startView') {
            if (!is_string($value) || !preg_match('/^[\w-]{1,80}$/D', $value)) $invalid();
        } elseif ($key === 'table:students:showGroups') {
            if (!is_bool($value)) $invalid();
        } elseif (str_contains($key, ':width:') || str_ends_with($key, ':pageSize')) {
            if ((!is_int($value) && !is_float($value)) || !is_finite((float) $value) || $value < 1 || $value > 10000) $invalid();
        } elseif (!is_array($value) || count($value) > 10000 || !gateway_is_list($value)) $invalid();
        else foreach ($value as $item) if (!is_string($item) || mb_strlen($item) > 300) $invalid();
    }
    if (strlen(json_encode($changes, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)) > 512 * 1024) $invalid();
    return $changes;
}

function gateway_ensure_interface_layout(PDO $pdo): void
{
    static $prepared = null;
    if ($prepared === $pdo) return;
    $pdo->exec(<<<'SQL'
CREATE TABLE IF NOT EXISTS ais_interface_layout (
  state_key VARCHAR(64) NOT NULL,
  preference_key VARCHAR(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  value_json MEDIUMTEXT NOT NULL,
  PRIMARY KEY (state_key, preference_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
SQL);
    $prepared = $pdo;
}

function gateway_read_interface_layout(?PDO $pdo = null): array
{
    $pdo ??= gateway_record_locks_pdo();
    gateway_ensure_interface_layout($pdo);
    $statement = $pdo->prepare('SELECT preference_key, value_json FROM ais_interface_layout WHERE state_key = ?');
    $statement->execute([gateway_shared_state_key()]);
    $preferences = [];
    $initialized = false;
    foreach ($statement->fetchAll() as $row) {
        if ($row['preference_key'] === 'initialized') $initialized = $row['value_json'] === 'true';
        else $preferences[$row['preference_key']] = json_decode($row['value_json'], true, 512, JSON_THROW_ON_ERROR);
    }
    return ['preferences' => (object) $preferences, 'initialized' => $initialized];
}

function gateway_save_interface_layout(array $changes, ?PDO $pdo = null): array
{
    gateway_validate_interface_layout($changes);
    $pdo ??= gateway_record_locks_pdo();
    gateway_ensure_interface_layout($pdo);
    $pdo->beginTransaction();
    try {
        $statement = $pdo->prepare("INSERT IGNORE INTO ais_interface_layout VALUES (?, 'initialized', 'false')");
        $statement->execute([gateway_shared_state_key()]);
        $statement = $pdo->prepare("SELECT value_json FROM ais_interface_layout WHERE state_key = ? AND preference_key = 'initialized' FOR UPDATE");
        $statement->execute([gateway_shared_state_key()]);
        $statement->fetchAll();
        $statement = $pdo->prepare('INSERT INTO ais_interface_layout VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value_json = VALUES(value_json)');
        foreach ($changes as $key => $value) $statement->execute([gateway_shared_state_key(), $key, json_encode($value, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)]);
        $pdo->commit();
    } catch (Throwable $error) { if ($pdo->inTransaction()) $pdo->rollBack(); throw $error; }
    return gateway_read_interface_layout($pdo);
}

function gateway_handle_interface_layout(string $method, string $body): never
{
    try {
        if ($method === 'GET') $result = gateway_read_interface_layout();
        elseif (in_array($method, ['PATCH', 'POST'], true)) {
            if (strlen($body) > 512 * 1024) gateway_fail(413, 'Настройки компоновки слишком велики.');
            $payload = gateway_read_json_body($body);
            if (($payload['initialize'] ?? false) === true) gateway_fail(403, 'Перенос компоновки выполняется из локальной системы.');
            $changes = gateway_validate_interface_layout($payload['changes'] ?? null);
            $result = gateway_save_interface_layout($changes);
        } else gateway_fail(405, 'Метод не поддерживается.');
        gateway_json(200, ['ok' => true, ...$result, 'canInitialize' => false]);
    } catch (Throwable $error) { gateway_fail($error->getCode() === 400 ? 400 : 503, $error->getMessage()); }
}

function gateway_shared_auth_role_identity(array $user): array
{
    $login = ais_auth_normalize_login((string) ($user['login'] ?? ''));
    $kind = !empty($user['employeeId']) || ($user['authSource'] ?? '') === 'employee' ? 'employee' : 'manual';
    return ['login' => $login, 'kind' => $kind, 'key' => hash('sha256', $kind . "\0" . $login)];
}

function gateway_apply_shared_auth_role(array $user, ?array $row): array
{
    $identity = gateway_shared_auth_role_identity($user);
    if ($row === null) return [...$user, 'sharedRoleVersion' => '0'];
    $allowed = $identity['kind'] === 'employee' ? ['partner', 'manager'] : ['manager', 'admin'];
    if (($row['principal_key'] ?? '') !== $identity['key'] || !in_array($row['role'] ?? '', $allowed, true)) {
        throw new RuntimeException('Некорректное общее назначение роли. Обратитесь к администратору.');
    }
    return [...$user, 'role' => $row['role'], 'sharedRoleVersion' => (string) $row['revision'],
        ...($identity['kind'] === 'employee' ? ['employeeRoleOverride' => $row['role']] : [])];
}

function gateway_shared_auth_role_expected_version(?array $before, array $after, string $expected): string
{
    if ($before === null || gateway_shared_auth_role_identity($before)['key'] === gateway_shared_auth_role_identity($after)['key']) return $expected;
    if ($expected !== (string) ($before['sharedRoleVersion'] ?? '0')) {
        throw new RuntimeException('Роль уже изменена. Обновите список пользователей перед изменением логина или привязки.', 409);
    }
    return '0';
}

function gateway_ensure_shared_auth_roles(PDO $pdo): void
{
    static $prepared = null;
    if ($prepared === $pdo) return;
    $pdo->exec(<<<'SQL'
CREATE TABLE IF NOT EXISTS ais_auth_roles (
  state_key VARCHAR(64) NOT NULL,
  principal_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  login VARCHAR(64) NOT NULL,
  principal_type VARCHAR(16) NOT NULL,
  role VARCHAR(16) NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL,
  updated_by VARCHAR(160) NOT NULL DEFAULT '',
  PRIMARY KEY (state_key, principal_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
SQL);
    $prepared = $pdo;
}

function gateway_resolve_shared_auth_users(array $users, ?PDO $pdo = null): array
{
    if (gateway_database_demo_mode_enabled()) return $users;
    $pdo ??= gateway_record_locks_pdo();
    gateway_ensure_shared_auth_roles($pdo);
    $statement = $pdo->prepare('SELECT principal_key, role, revision FROM ais_auth_roles WHERE state_key = ?');
    $statement->execute([gateway_shared_state_key()]);
    $roles = [];
    foreach ($statement->fetchAll() as $row) $roles[$row['principal_key']] = $row;
    $missing = array_filter($users, static fn(array $user): bool => !isset($roles[gateway_shared_auth_role_identity($user)['key']]));
    if ($missing !== []) {
        gateway_initialize_shared_auth_roles($missing, $pdo);
        $statement->execute([gateway_shared_state_key()]);
        foreach ($statement->fetchAll() as $row) $roles[$row['principal_key']] = $row;
    }
    return array_map(static fn(array $user): array => gateway_apply_shared_auth_role(
        $user, $roles[gateway_shared_auth_role_identity($user)['key']] ?? null
    ), $users);
}

function gateway_resolve_shared_auth_user(array $user): array
{
    if (($user['role'] ?? '') === 'student') return $user;
    if (gateway_database_demo_mode_enabled()) return $user;
    $pdo = gateway_record_locks_pdo();
    gateway_ensure_shared_auth_roles($pdo);
    $statement = $pdo->prepare('SELECT principal_key, role, revision FROM ais_auth_roles WHERE state_key = ? AND principal_key = ?');
    $statement->execute([gateway_shared_state_key(), gateway_shared_auth_role_identity($user)['key']]);
    $row = $statement->fetch();
    if (!$row) {
        gateway_initialize_shared_auth_roles([$user], $pdo);
        $statement->execute([gateway_shared_state_key(), gateway_shared_auth_role_identity($user)['key']]);
        $row = $statement->fetch();
    }
    return gateway_apply_shared_auth_role($user, $row ?: null);
}

function gateway_initialize_shared_auth_roles(array $users, PDO $pdo): void
{
    gateway_ensure_shared_auth_roles($pdo);
    $statement = $pdo->prepare("INSERT IGNORE INTO ais_auth_roles
      (state_key, principal_key, login, principal_type, role, revision, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), 'initial-import')");
    foreach ($users as $user) {
        $identity = gateway_shared_auth_role_identity($user);
        ais_auth_validate_login($identity['login']);
        gateway_apply_shared_auth_role($user, ['principal_key' => $identity['key'], 'role' => $user['role'], 'revision' => 1]);
        $statement->execute([gateway_shared_state_key(), $identity['key'], $identity['login'], $identity['kind'], $user['role']]);
    }
}

function gateway_save_shared_auth_role(array $user, string $expectedVersion, string $actorLogin, ?PDO $pdo = null): array
{
    $identity = gateway_shared_auth_role_identity($user);
    ais_auth_validate_login($identity['login']);
    gateway_apply_shared_auth_role($user, ['principal_key' => $identity['key'], 'role' => $user['role'], 'revision' => 1]);
    $pdo ??= gateway_record_locks_pdo();
    gateway_ensure_shared_auth_roles($pdo);
    $pdo->beginTransaction();
    try {
        $statement = $pdo->prepare('INSERT INTO ais_auth_roles
          (state_key, principal_key, login, principal_type, role, revision, updated_at, updated_by)
          VALUES (?, ?, ?, ?, ?, 0, UTC_TIMESTAMP(3), ?)
          ON DUPLICATE KEY UPDATE principal_key = VALUES(principal_key)');
        $statement->execute([gateway_shared_state_key(), $identity['key'], $identity['login'], $identity['kind'], $user['role'], mb_substr($actorLogin, 0, 160)]);
        $statement = $pdo->prepare('SELECT principal_key, role, revision FROM ais_auth_roles WHERE state_key = ? AND principal_key = ? FOR UPDATE');
        $statement->execute([gateway_shared_state_key(), $identity['key']]);
        $row = $statement->fetch();
        if ((string) $row['revision'] !== $expectedVersion) {
            throw new RuntimeException('Роль уже изменена на сайте или другом компьютере. Закройте окно, обновите список пользователей и повторите изменение.', 409);
        }
        $statement = $pdo->prepare('UPDATE ais_auth_roles SET role = ?, revision = revision + 1,
          updated_at = UTC_TIMESTAMP(3), updated_by = ? WHERE state_key = ? AND principal_key = ?');
        $statement->execute([$user['role'], mb_substr($actorLogin, 0, 160), gateway_shared_state_key(), $identity['key']]);
        $result = gateway_apply_shared_auth_role($user, [...$row, 'role' => $user['role'], 'revision' => (string) ((int) $row['revision'] + 1)]);
        $pdo->commit();
        return $result;
    } catch (Throwable $error) {
        if ($pdo->inTransaction()) $pdo->rollBack();
        throw $error;
    }
}

function gateway_sync_employee_auth_users(): array
{
    $lockPath = ais_auth_storage_root() . '/employee-users-sync.lock';
    $lock = fopen($lockPath, 'c+b');
    if (!is_resource($lock) || !flock($lock, LOCK_EX)) {
        if (is_resource($lock)) {
            fclose($lock);
        }
        throw new RuntimeException('Не удалось заблокировать синхронизацию пользователей.');
    }
    try {
        $pdo = gateway_record_locks_pdo();
        gateway_shared_state_ensure_contract_expiration($pdo);
        $contracts = gateway_shared_state_read_collection($pdo, 'contracts');
        $directory = gateway_build_employee_auth_directory($contracts);
        $originalUsers = ais_auth_load_users();
        $users = gateway_resolve_shared_auth_users($originalUsers, $pdo);
        $stats = [
            'total' => count($directory['employees']),
            'created' => 0,
            'updated' => 0,
            'unchanged' => 0,
            'skipped' => (int) $directory['skipped'],
            'conflicts' => 0,
            'duplicatesCollapsed' => (int) $directory['duplicatesCollapsed'],
            'blockedMissing' => 0,
        ];
        $matchedUserIds = [];
        $now = gmdate('c');
        foreach ($directory['employees'] as $employee) {
            $index = null;
            foreach ($users as $userIndex => $candidate) {
                if (trim((string) ($candidate['employeeId'] ?? '')) === (string) $employee['id']) {
                    $index = $userIndex;
                    break;
                }
            }
            if ($index === null) {
                foreach ($users as $userIndex => $candidate) {
                    if ((string) ($candidate['role'] ?? '') !== 'admin'
                        && ais_auth_normalize_login((string) ($candidate['login'] ?? '')) === $employee['login']) {
                        $index = $userIndex;
                        break;
                    }
                }
            }
            if ($index === null) {
                $adminCollision = false;
                foreach ($users as $candidate) {
                    if (ais_auth_normalize_login((string) ($candidate['login'] ?? '')) === $employee['login']) {
                        $adminCollision = true;
                        break;
                    }
                }
                if ($adminCollision) {
                    $stats['conflicts']++;
                    continue;
                }
            }
            if ($index !== null) {
                $loginCollision = false;
                foreach ($users as $otherIndex => $candidate) {
                    if ($otherIndex !== $index
                        && ais_auth_normalize_login((string) ($candidate['login'] ?? '')) === $employee['login']) {
                        $loginCollision = true;
                        break;
                    }
                }
                if ($loginCollision) {
                    $current = $users[$index];
                    $matchedUserIds[(string) ($current['id'] ?? '')] = true;
                    if ((string) ($current['status'] ?? '') !== 'blocked') {
                        $users[$index] = [
                            ...$current,
                            'status' => 'blocked',
                            'updatedAt' => $now,
                        ];
                        $stats['updated']++;
                    }
                    $stats['conflicts']++;
                    continue;
                }
            }
            $fingerprint = gateway_employee_credential_fingerprint($employee);
            if ($index === null) {
                $generatedId = 'employee:' . substr(hash(
                        'sha256',
                        (string) $employee['id'] . "\0" . (string) $employee['login']
                    ), 0, 24);
                $users[] = [
                    'id' => $generatedId,
                    'employeeId' => (string) $employee['id'],
                    'authSource' => 'employee',
                    'login' => (string) $employee['login'],
                    'name' => (string) $employee['name'],
                    'role' => 'partner',
                    'status' => (string) $employee['access']['status'],
                    'employeeRoleOverride' => 'partner',
                    'employeeStatusOverride' => '',
                    'email' => (string) $employee['email'],
                    'phone' => (string) $employee['phone'],
                    'passwordHash' => ais_auth_hash_password((string) $employee['password']),
                    'employeeCredentialFingerprint' => $fingerprint,
                    'createdAt' => $now,
                    'updatedAt' => $now,
                    'lastLoginAt' => '',
                ];
                $matchedUserIds[$generatedId] = true;
                $stats['created']++;
                continue;
            }
            $current = $users[$index];
            $matchedUserIds[(string) ($current['id'] ?? '')] = true;
            $wasEmployeeManaged = (string) ($current['authSource'] ?? '') === 'employee';
            $rawRoleOverride = $wasEmployeeManaged
                ? (string) ($current['employeeRoleOverride'] ?? '')
                : ((string) ($current['role'] ?? '') !== (string) $employee['access']['role']
                    ? (string) ($current['role'] ?? '')
                    : '');
            $rawStatusOverride = $wasEmployeeManaged
                ? (string) ($current['employeeStatusOverride'] ?? '')
                : ((string) $employee['access']['status'] === 'active'
                    && (string) ($current['status'] ?? '') !== 'active'
                        ? (string) ($current['status'] ?? '')
                        : '');
            $roleOverride = in_array($rawRoleOverride, ['manager', 'partner'], true)
                ? $rawRoleOverride
                : '';
            $statusOverride = in_array($rawStatusOverride, ['active', 'blocked'], true)
                ? $rawStatusOverride
                : '';
            $next = [
                ...$current,
                'employeeId' => (string) $employee['id'],
                'authSource' => 'employee',
                'login' => (string) $employee['login'],
                'name' => (string) $employee['name'],
                'employeeRoleOverride' => $roleOverride,
                'employeeStatusOverride' => $statusOverride,
                'role' => $roleOverride !== ''
                    ? $roleOverride
                    : (string) $employee['access']['role'],
                'status' => (string) $employee['access']['status'] === 'blocked'
                    ? 'blocked'
                    : ($statusOverride !== '' ? $statusOverride : (string) $employee['access']['status']),
                'email' => trim((string) ($current['email'] ?? '')) !== ''
                    ? (string) $current['email']
                    : (string) $employee['email'],
                'phone' => trim((string) ($current['phone'] ?? '')) !== ''
                    ? (string) $current['phone']
                    : (string) $employee['phone'],
            ];
            if (!in_array((string) ($next['role'] ?? ''), ['manager', 'partner'], true)) {
                $next['role'] = (string) $employee['access']['role'];
            }
            if (!in_array((string) ($next['status'] ?? ''), ['active', 'blocked'], true)) {
                $next['status'] = (string) $employee['access']['status'];
            }
            $passwordCurrent = hash_equals(
                (string) ($current['employeeCredentialFingerprint'] ?? ''),
                $fingerprint
            ) || ais_auth_verify_password(
                (string) $employee['password'],
                (string) ($current['passwordHash'] ?? '')
            );
            if (!$passwordCurrent) {
                $next['passwordHash'] = ais_auth_hash_password((string) $employee['password']);
            }
            $next['employeeCredentialFingerprint'] = $fingerprint;
            $changed = false;
            foreach ([
                'employeeId', 'authSource', 'login', 'name', 'role', 'status', 'email', 'phone',
                'employeeRoleOverride', 'employeeStatusOverride',
                'passwordHash', 'employeeCredentialFingerprint',
            ] as $key) {
                if ((string) ($current[$key] ?? '') !== (string) ($next[$key] ?? '')) {
                    $changed = true;
                    break;
                }
            }
            if ($changed) {
                $next['updatedAt'] = $now;
                $users[$index] = $next;
                $stats['updated']++;
            } else {
                $stats['unchanged']++;
            }
        }
        foreach ($users as $userIndex => $current) {
            $userId = (string) ($current['id'] ?? '');
            if ((string) ($current['authSource'] ?? '') !== 'employee'
                || isset($matchedUserIds[$userId])
                || (string) ($current['status'] ?? '') === 'blocked') {
                continue;
            }
            $users[$userIndex]['status'] = 'blocked';
            $users[$userIndex]['updatedAt'] = $now;
            $stats['updated']++;
            $stats['blockedMissing']++;
        }
        $users = gateway_resolve_shared_auth_users($users, $pdo);
        if ($stats['created'] > 0 || $stats['updated'] > 0 || $users !== $originalUsers) {
            ais_auth_write_users($users);
        }
        return [
            'users' => $users,
            'employees' => $directory['employees'],
            'stats' => $stats,
        ];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function gateway_find_partner_employee(string $login, string $password): ?array
{
    $normalizedLogin = ais_auth_normalize_login($login);
    if ($normalizedLogin === '' || $password === '') {
        return null;
    }
    $pdo = gateway_record_locks_pdo();
    gateway_shared_state_ensure_contract_expiration($pdo);
    $contracts = gateway_shared_state_read_collection($pdo, 'contracts');
    $matches = [];
    foreach ($contracts as $employee) {
        if (!is_array($employee)
            || ais_auth_normalize_login((string) ($employee['login'] ?? '')) !== $normalizedLogin) {
            continue;
        }
        $expectedPassword = (string) ($employee['password'] ?? '');
        if ($expectedPassword === '' || !hash_equals($expectedPassword, $password)) {
            continue;
        }
        $employeeId = trim((string) ($employee['id'] ?? ''));
        if ($employeeId === '') {
            $employeeId = substr(hash('sha256', $normalizedLogin . '|' . (string) ($employee['contractNo'] ?? '')), 0, 24);
        }
        $employee['id'] = $employeeId;
        $matches[] = $employee;
    }
    if ($matches === []) {
        return null;
    }
    usort($matches, 'gateway_compare_partner_records');
    if ((string) (gateway_employee_auth_access($matches[0])['status'] ?? '') !== 'active') {
        return null;
    }
    return $matches[0];
}

function gateway_read_json_body(string $body): array
{
    $payload = json_decode($body, true);
    if (!is_array($payload)) {
        gateway_fail(400, 'Некорректный JSON в запросе.');
    }
    return $payload;
}

function gateway_handle_auth_route(string $method, string $path, string $body): void
{
    if ($method === 'POST' && $path === '/api/auth/login') {
        $payload = gateway_read_json_body($body);
        $normalizedLogin = ais_auth_normalize_login((string) ($payload['login'] ?? ''));
        $findStoredMatch = static function (array $users) use ($normalizedLogin): ?array {
            foreach ($users as $candidate) {
                if (ais_auth_normalize_login((string) ($candidate['login'] ?? '')) === $normalizedLogin) {
                    return $candidate;
                }
            }
            return null;
        };
        $findLinkedUserForEmployee = static function (array $users, array $employee): ?array {
            $employeeId = (string) ($employee['id'] ?? '');
            foreach ($users as $candidate) {
                if (
                    (string) ($candidate['authSource'] ?? '') === 'employee'
                    && (string) ($candidate['employeeId'] ?? '') === $employeeId
                ) {
                    return $candidate;
                }
            }
            return null;
        };
        $storedUsers = ais_auth_load_users();
        $storedMatch = $findStoredMatch($storedUsers);
        $hasEmployeeAccounts = false;
        foreach ($storedUsers as $candidate) {
            if ((string) ($candidate['authSource'] ?? '') === 'employee') {
                $hasEmployeeAccounts = true;
                break;
            }
        }
        $synchronizedUsers = null;
        $directorySynchronized = false;
        $linkedSyncRequired = $storedMatch !== null
            && (string) ($storedMatch['authSource'] ?? '') === 'employee';
        $shouldSynchronize = !gateway_database_demo_mode_enabled()
            && (!$hasEmployeeAccounts || $linkedSyncRequired);
        if ($shouldSynchronize) {
            try {
                $synchronizedUsers = gateway_sync_employee_auth_users()['users'];
                $directorySynchronized = true;
                $storedUsers = $synchronizedUsers;
                $storedMatch = $findStoredMatch($storedUsers);
            } catch (Throwable $employeeSyncError) {
                error_log('Employee user synchronization is temporarily unavailable: ' . $employeeSyncError->getMessage());
                if ($linkedSyncRequired) {
                    gateway_fail(503, 'Не удалось проверить актуальные реквизиты СДО. Повторите вход позже.');
                }
            }
        }
        $user = ais_auth_login((string) ($payload['login'] ?? ''), (string) ($payload['password'] ?? ''));
        $linkedEmployeeUser = null;
        if ($user === null && $storedMatch === null && !$directorySynchronized) {
            try {
                $employee = gateway_find_partner_employee(
                    (string) ($payload['login'] ?? ''),
                    (string) ($payload['password'] ?? '')
                );
                if ($employee !== null) {
                    $linkedEmployeeUser = $findLinkedUserForEmployee($storedUsers, $employee);
                    if (!gateway_database_demo_mode_enabled()) {
                        try {
                            $synchronizedUsers = gateway_sync_employee_auth_users()['users'];
                            $directorySynchronized = true;
                            $storedMatch = $findStoredMatch($synchronizedUsers);
                            $user = ais_auth_login(
                                (string) ($payload['login'] ?? ''),
                                (string) ($payload['password'] ?? '')
                            );
                        } catch (Throwable $employeeCreateError) {
                            error_log('Employee account creation during login failed: ' . $employeeCreateError->getMessage());
                            if ($linkedEmployeeUser !== null) {
                                gateway_fail(503, 'Не удалось проверить актуальные реквизиты СДО. Повторите вход позже.');
                            }
                        }
                    }
                    if ($user === null && !$directorySynchronized && $linkedEmployeeUser === null) {
                        $user = ais_auth_login_partner($employee);
                    }
                }
            } catch (Throwable $partnerLoginError) {
                error_log('Partner authentication is temporarily unavailable: ' . $partnerLoginError->getMessage());
            }
        }
        if ($user === null && $storedMatch === null && !gateway_database_demo_mode_enabled()) {
            $headers = ['x-ais-client-ip' => substr((string) ($_SERVER['REMOTE_ADDR'] ?? ''), 0, 80)];
            $response = gateway_run_node('/api/auth/student-credentials', 'POST', $headers, json_encode([
                'login' => (string) ($payload['login'] ?? ''), 'password' => (string) ($payload['password'] ?? '')
            ], JSON_UNESCAPED_UNICODE));
            $studentResult = json_decode((string) ($response['body'] ?? ''), true);
            if ((int) ($response['status'] ?? 0) === 200 && is_array($studentResult['user'] ?? null)) {
                $user = ais_auth_login_student($studentResult['user']);
            } elseif ((int) ($response['status'] ?? 0) !== 401) {
                gateway_send_node_response($response);
            }
        }
        if ($user === null) {
            gateway_fail(401, 'Неверный логин или пароль.');
        }
        $user = gateway_resolve_shared_auth_user($user);
        ais_audit_try_append([
            'action' => 'Вход в систему',
            'area' => 'Авторизация',
            'entityType' => 'user',
            'entityId' => $user['id'] ?? '',
            'entityLabel' => $user['login'] ?? '',
        ], $user);
        gateway_database_demo_mode_clear_http_cache();
        gateway_json(200, [
            'ok' => true,
            'user' => gateway_database_demo_public_user($user),
            'sessionExpiresAt' => ais_auth_session_expires_at_ms(),
            'demoModeEnabled' => gateway_database_demo_mode_enabled(),
        ]);
    }
    if ($method === 'GET' && $path === '/api/auth/me') {
        $user = gateway_require_user();
        gateway_database_demo_mode_clear_http_cache();
        gateway_json(200, [
            'ok' => true,
            'user' => gateway_database_demo_public_user($user),
            'sessionExpiresAt' => ais_auth_session_expires_at_ms(),
            'demoModeEnabled' => gateway_database_demo_mode_enabled(),
        ]);
    }
    if ($method === 'POST' && $path === '/api/auth/logout') {
        $user = ais_auth_current_user();
        if ($user !== null) {
            ais_audit_try_append([
                'action' => 'Выход из системы',
                'area' => 'Авторизация',
                'entityType' => 'user',
                'entityId' => $user['id'] ?? '',
                'entityLabel' => $user['login'] ?? '',
            ], $user);
        }
        ais_auth_logout();
        gateway_json(200, ['ok' => true]);
    }
    if ($method === 'POST' && $path === '/api/auth/profile') {
        if (gateway_database_demo_mode_enabled()) {
            gateway_database_demo_mode_fail();
        }
        $user = gateway_require_user();
        if ((string) ($user['role'] ?? '') === 'partner') {
            gateway_fail(403, 'Данные партнёра изменяются в карточке сотрудника.');
        }
        $payload = gateway_read_json_body($body);
        $updated = ais_auth_update_profile(
            (string) $user['id'],
            (string) ($payload['email'] ?? ''),
            (string) ($payload['phone'] ?? '')
        );
        $updated = gateway_resolve_shared_auth_user($updated);
        ais_audit_try_append([
            'action' => 'Изменён личный кабинет',
            'area' => 'Пользователи',
            'entityType' => 'user',
            'entityId' => $user['id'] ?? '',
            'entityLabel' => $user['login'] ?? '',
            'changes' => [
                ['field' => 'email', 'label' => 'Email', 'before' => $user['email'] ?? '', 'after' => $updated['email'] ?? ''],
                ['field' => 'phone', 'label' => 'Телефон', 'before' => $user['phone'] ?? '', 'after' => $updated['phone'] ?? ''],
            ],
        ], $updated);
        gateway_json(200, ['ok' => true, 'user' => $updated]);
    }
    if ($method === 'POST' && $path === '/api/auth/password') {
        if (gateway_database_demo_mode_enabled()) {
            gateway_database_demo_mode_fail();
        }
        $user = gateway_require_user();
        if ((string) ($user['role'] ?? '') === 'partner') {
            gateway_fail(403, 'Пароль партнёра изменяется в реквизитах СДО сотрудника.');
        }
        if (trim((string) ($user['employeeId'] ?? '')) !== '') {
            gateway_fail(403, 'Пароль связанной учётной записи изменяется в реквизитах СДО сотрудника.');
        }
        $payload = gateway_read_json_body($body);
        ais_auth_change_password(
            (string) $user['id'],
            (string) ($payload['currentPassword'] ?? ''),
            (string) ($payload['newPassword'] ?? '')
        );
        ais_audit_try_append([
            'action' => 'Изменён пароль',
            'area' => 'Пользователи',
            'entityType' => 'user',
            'entityId' => $user['id'] ?? '',
            'entityLabel' => $user['login'] ?? '',
            'field' => 'password',
            'before' => '[скрыто]',
            'after' => '[скрыто]',
        ], $user);
        gateway_json(200, ['ok' => true]);
    }
}

function gateway_audit_filters(): array
{
    $filters = [];
    foreach ([
        'q', 'from', 'to', 'user', 'userName', 'role', 'action', 'area', 'entityType',
        'entityId', 'entityLabel', 'field', 'before', 'after', 'details', 'ip',
        'userAgent', 'source',
    ] as $key) {
        $filters[$key] = (string) ($_GET[$key] ?? '');
    }
    return $filters;
}

function gateway_handle_audit_routes(
    string $method,
    string $path,
    string $body,
    array $currentUser
): void {
    if ($method === 'POST' && $path === '/api/audit/log') {
        $entry = ais_audit_append(gateway_read_json_body($body), $currentUser);
        gateway_json(201, ['ok' => true, 'entry' => $entry]);
    }
    if ($method === 'GET' && $path === '/api/admin/audit') {
        gateway_require_admin($currentUser);
        gateway_json(200, ais_audit_query(
            gateway_audit_filters(),
            (int) ($_GET['page'] ?? 1),
            (int) ($_GET['pageSize'] ?? 50)
        ));
    }
    if ($method === 'GET' && $path === '/api/admin/audit/export') {
        gateway_require_admin($currentUser);
        $csv = ais_audit_export_csv(gateway_audit_filters());
        $fileName = 'audit-log-' . gmdate('Y-m-d_H-i-s') . '.csv';
        header('Content-Type: text/csv; charset=utf-8');
        header('Content-Disposition: attachment; filename="' . $fileName . '"');
        header('Content-Length: ' . strlen($csv));
        header('Cache-Control: no-store');
        header('X-Content-Type-Options: nosniff');
        echo $csv;
        exit;
    }
    if ($method === 'GET' && in_array($path, [
        '/api/students/audit',
        '/api/students/audit/export',
    ], true)) {
        $legacyStudentId = trim((string) ($_GET['studentId'] ?? ''));
        $entityType = trim((string) ($_GET['entityType'] ?? '')) === 'contracts'
            ? 'contracts'
            : 'students';
        $entityId = trim((string) ($_GET['entityId'] ?? $legacyStudentId));
        if ($entityId === '' || mb_strlen($entityId, 'UTF-8') > 240) {
            gateway_fail(
                400,
                $entityType === 'contracts'
                    ? 'Не указан сотрудник для просмотра журнала.'
                    : 'Не указан слушатель для просмотра журнала.'
            );
        }
        $scope = [
            'entityTypeExact' => $entityType,
            'entityIdExact' => $entityId,
        ];
        $filters = array_merge(gateway_audit_filters(), $scope);
        if (str_ends_with($path, '/export')) {
            $csv = ais_audit_export_csv($filters);
            $safeId = preg_replace('/[^A-Za-z0-9_-]+/', '-', $entityId) ?: 'log';
            $prefix = $entityType === 'contracts' ? 'employee-audit-' : 'student-audit-';
            $fileName = $prefix . substr($safeId, 0, 80) . '-' . gmdate('Y-m-d_H-i-s') . '.csv';
            header('Content-Type: text/csv; charset=utf-8');
            header('Content-Disposition: attachment; filename="' . $fileName . '"');
            header('Content-Length: ' . strlen($csv));
            header('Cache-Control: no-store');
            header('X-Content-Type-Options: nosniff');
            echo $csv;
            exit;
        }
        gateway_json(200, ais_audit_query(
            $filters,
            (int) ($_GET['page'] ?? 1),
            (int) ($_GET['pageSize'] ?? 50),
            $scope
        ));
    }
}

function gateway_handle_admin_users(string $method, string $path, string $body, array $currentUser): void
{
    if (!str_starts_with($path, '/api/admin/users')) {
        return;
    }
    gateway_require_admin($currentUser);
    if ($method === 'GET' && $path === '/api/admin/users') {
        $synchronized = gateway_sync_employee_auth_users();
        gateway_json(200, [
            'users' => array_map('ais_auth_public_user', $synchronized['users']),
            'employees' => array_map('gateway_public_auth_employee', $synchronized['employees']),
            'employeeSync' => $synchronized['stats'],
        ]);
    }
    if ($method === 'POST' && $path === '/api/admin/users') {
        $payload = gateway_read_json_body($body);
        $manualPasswordChanged = (string) ($payload['password'] ?? '') !== '';
        $synchronized = gateway_sync_employee_auth_users();
        $users = $synchronized['users'];
        $requestedEmployeeId = trim((string) ($payload['employeeId'] ?? ''));
        $employee = null;
        if ($requestedEmployeeId !== '') {
            foreach ($synchronized['employees'] as $candidate) {
                if ((string) ($candidate['id'] ?? '') === $requestedEmployeeId) {
                    $employee = $candidate;
                    break;
                }
            }
            if ($employee === null) {
                gateway_fail(400, 'Выбранная карточка сотрудника не найдена.');
            }
        }
        $id = trim((string) ($payload['id'] ?? ''));
        if ($id === '' && $employee !== null) {
            foreach ($users as $candidate) {
                if ((string) ($candidate['employeeId'] ?? '') === (string) $employee['id']
                    || ais_auth_normalize_login((string) ($candidate['login'] ?? '')) === (string) $employee['login']) {
                    $id = (string) ($candidate['id'] ?? '');
                    break;
                }
            }
        }
        $before = null;
        $beforePrivate = null;
        foreach ($users as $candidate) {
            if ((string) ($candidate['id'] ?? '') === $id) {
                $beforePrivate = $candidate;
                $before = ais_auth_public_user($candidate);
                break;
            }
        }
        if (trim((string) ($beforePrivate['employeeId'] ?? '')) !== '' && $employee === null) {
            gateway_fail(400, 'Связанную учётную запись нельзя отвязать от карточки сотрудника.');
        }
        if ($employee !== null) {
            $fingerprint = gateway_employee_credential_fingerprint($employee);
            $payload['id'] = $id;
            $payload['employeeId'] = (string) $employee['id'];
            $payload['login'] = (string) $employee['login'];
            $payload['name'] = (string) $employee['name'];
            $payload['role'] = (string) ($payload['role']
                ?? $beforePrivate['role']
                ?? 'partner');
            $requestedStatus = (string) ($payload['status']
                ?? $beforePrivate['status']
                ?? $employee['access']['status']);
            $payload['status'] = (string) $employee['access']['status'] === 'blocked'
                ? 'blocked'
                : $requestedStatus;
            $payload['employeeRoleOverride'] = $payload['role'] === (string) $employee['access']['role']
                ? ''
                : $payload['role'];
            $payload['employeeStatusOverride'] = $payload['status'] === (string) $employee['access']['status']
                ? ''
                : $payload['status'];
            $payload['email'] = (string) ($payload['email']
                ?? $beforePrivate['email']
                ?? $employee['email']);
            $payload['phone'] = (string) ($payload['phone']
                ?? $beforePrivate['phone']
                ?? $employee['phone']);
            $payload['password'] = (string) ($beforePrivate['employeeCredentialFingerprint'] ?? '') === $fingerprint
                ? ''
                : (string) $employee['password'];
            $payload['employeeCredentialFingerprint'] = $fingerprint;
        }
        $saved = ais_auth_admin_save_user(
            $payload,
            (string) $currentUser['id'],
            static fn(array $user): array => gateway_save_shared_auth_role(
                $user, gateway_shared_auth_role_expected_version($beforePrivate, $user, (string) ($payload['sharedRoleVersion'] ?? '0')), (string) $currentUser['login']
            )
        );
        $changes = [];
        foreach ([
            'login' => 'Логин',
            'name' => 'Имя',
            'role' => 'Роль',
            'status' => 'Статус',
            'email' => 'Email',
            'phone' => 'Телефон',
        ] as $key => $label) {
            $oldValue = (string) ($before[$key] ?? '');
            $newValue = (string) ($saved[$key] ?? '');
            if ($oldValue !== $newValue) {
                $changes[] = ['field' => $key, 'label' => $label, 'before' => $oldValue, 'after' => $newValue];
            }
        }
        if ($manualPasswordChanged && $employee === null) {
            $changes[] = ['field' => 'password', 'label' => 'Пароль', 'before' => '[скрыто]', 'after' => '[скрыто]'];
        }
        ais_audit_try_append([
            'action' => $before === null ? 'Создан пользователь' : 'Изменён пользователь',
            'area' => 'Пользователи',
            'entityType' => 'user',
            'entityId' => $saved['id'] ?? '',
            'entityLabel' => $saved['login'] ?? '',
            'changes' => $changes,
        ], $currentUser);
        gateway_json(200, ['ok' => true, 'user' => $saved]);
    }
    gateway_fail(405, 'Method not allowed');
}

function gateway_serve_protected_data(string $path): void
{
    $user = gateway_require_user();
    if (in_array((string) ($user['role'] ?? ''), ['partner', 'student'], true)) {
        gateway_fail(403, 'Раздел недоступен в кабинете партнёра.');
    }
    $runtimeDataRoot = dirname(__DIR__, 2) . '/lms-runtime/data';
    $publicDataRoot = __DIR__ . '/data';
    $dataFile = static function (string $name) use ($runtimeDataRoot, $publicDataRoot): string {
        $runtimeFile = $runtimeDataRoot . '/' . $name;
        return is_file($runtimeFile) ? $runtimeFile : $publicDataRoot . '/' . $name;
    };
    $allowed = [
        '/data/program-registry.js' => $dataFile('program-registry.js'),
        '/data/program-payment-registry.js' => $dataFile('program-payment-registry.js'),
        '/data/seed.js' => $dataFile('seed.js'),
        '/data/max-messenger-icon.png' => ['file' => $dataFile('max-messenger-icon.png'), 'type' => 'image/png'],
    ];
    $selected = $allowed[$path] ?? '';
    $file = is_array($selected) ? (string) ($selected['file'] ?? '') : (string) $selected;
    if ($file === '' || !is_file($file)) {
        gateway_fail(404, 'Not found');
    }
    header('Content-Type: ' . (is_array($selected)
        ? (string) ($selected['type'] ?? 'application/octet-stream')
        : 'text/javascript; charset=utf-8'));
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    readfile($file);
    exit;
}

function gateway_send_node_response(array $response): void
{
    http_response_code((int) $response['status']);
    $blocked = ['connection', 'transfer-encoding', 'content-length', 'set-cookie'];
    foreach ($response['headers'] as $name => $value) {
        if (in_array(strtolower((string) $name), $blocked, true)) {
            continue;
        }
        if (is_scalar($value)) {
            header((string) $name . ': ' . (string) $value);
        }
    }
    header('X-Content-Type-Options: nosniff');
    if (strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')) !== 'HEAD') {
        echo $response['body'];
    }
    exit;
}

function gateway_tunnel_runtime_is_fresh(array $runtime, ?int $now = null): bool
{
    $updatedAt = trim((string) ($runtime['updatedAt'] ?? ''));
    $parseableUpdatedAt = preg_replace(
        '/(\.\d{6})\d+(?=Z$|[+-]\d{2}:?\d{2}$)/',
        '$1',
        $updatedAt
    );
    $updatedTimestamp = $updatedAt === '' ? false : strtotime($parseableUpdatedAt ?? $updatedAt);
    if ($updatedTimestamp === false) {
        return false;
    }
    $currentTimestamp = $now ?? time();
    return $updatedTimestamp <= $currentTimestamp + AIS_TUNNEL_RUNTIME_CLOCK_SKEW_SECONDS
        && $currentTimestamp - $updatedTimestamp <= AIS_TUNNEL_RUNTIME_MAX_AGE_SECONDS;
}

function gateway_tunnel_settings(): ?array
{
    $path = __DIR__ . '/storage/tunnel-runtime.json';
    $text = is_file($path) ? file_get_contents($path) : false;
    $settings = $text === false ? null : json_decode($text, true);
    if (
        !is_array($settings)
        || ($settings['enabled'] ?? false) !== true
        || !gateway_tunnel_runtime_is_fresh($settings)
    ) {
        return null;
    }
    $baseUrl = rtrim(trim((string) ($settings['baseUrl'] ?? '')), '/');
    $secret = (string) ($settings['secret'] ?? '');
    $parts = parse_url($baseUrl);
    if (
        !is_array($parts)
        || strtolower((string) ($parts['scheme'] ?? '')) !== 'https'
        || trim((string) ($parts['host'] ?? '')) === ''
        || strlen($baseUrl) > 500
        || strlen($secret) < 32
        || strlen($secret) > 512
    ) {
        return null;
    }
    return ['baseUrl' => $baseUrl, 'secret' => $secret];
}

function gateway_handle_shared_auth_role_proxy(string $method, string $path, string $body): void
{
    if ($path !== '/api/auth/shared-roles') return;
    $settings = gateway_tunnel_settings();
    $headers = gateway_request_headers();
    $provided = (string) ($headers['x-ais-gateway-token'] ?? '');
    if ($settings === null || $provided === '' || !hash_equals($settings['secret'], $provided)) {
        gateway_fail(404, 'Not found');
    }
    if ($method !== 'POST') gateway_fail(405, 'Method not allowed');
    if (strlen($body) > 32 * 1024) gateway_fail(413, 'Запрос слишком большой.');
    $payload = gateway_read_json_body($body);
    $keys = $payload['principalKeys'] ?? null;
    if (!is_array($keys) || count($keys) < 1 || count($keys) > 200 || !gateway_is_list($keys)
        || ($payload['stateKey'] ?? '') !== gateway_shared_state_key()) {
        gateway_fail(400, 'Некорректный запрос ролей.');
    }
    foreach ($keys as $key) {
        if (!is_string($key) || preg_match('/^[a-f0-9]{64}$/D', $key) !== 1) gateway_fail(400, 'Некорректный запрос ролей.');
    }
    try {
        $pdo = gateway_record_locks_pdo();
        // Read only: this route must not initialize roles supplied by a stale local copy.
        $placeholders = implode(',', array_fill(0, count($keys), '?'));
        $query = $pdo->prepare('SELECT principal_key, role, revision FROM ais_auth_roles WHERE state_key = ? AND principal_key IN (' . $placeholders . ')');
        $query->execute([gateway_shared_state_key(), ...$keys]);
        gateway_json(200, ['ok' => true, 'roles' => $query->fetchAll()]);
    } catch (Throwable $error) {
        gateway_fail(503, 'Общее хранилище ролей временно недоступно.');
    }
}

function gateway_handle_advertising_source_proxy(
    string $method,
    string $path,
    string $body
): void {
    if ($path !== '/api/advertising/email-collector/source-proxy') {
        return;
    }
    $settings = gateway_tunnel_settings();
    $headers = gateway_request_headers();
    $providedSecret = trim((string) ($headers['x-ais-gateway-token'] ?? ''));
    if (
        $settings === null
        || $providedSecret === ''
        || !hash_equals((string) $settings['secret'], $providedSecret)
    ) {
        gateway_fail(404, 'Not found');
    }
    if ($method !== 'POST') {
        gateway_fail(405, 'Method not allowed');
    }
    if (strlen($body) > 64 * 1024) {
        gateway_fail(413, 'Настройки источника превышают допустимый размер.');
    }
    $headers['x-ais-user-id'] = 'advertising-source-proxy';
    $headers['x-ais-user-login'] = 'advertising-proxy';
    $headers['x-ais-user-name'] = 'Advertising source proxy';
    $headers['x-ais-user-role'] = 'admin';
    $headers['x-ais-session-id'] = hash('sha256', 'advertising-source-proxy');
    // Compatibility for older authenticated collectors. VITU is read through the encrypted
    // zifra-plus.ru queue by Node; no inbound connection to Server is required.
    $response = gateway_run_node($path, 'POST', $headers, $body);
    $response['headers']['X-AIS-Processing'] = 'site-proxy';
    gateway_send_node_response($response);
}

function gateway_sanitize_external_service_url(string $value, string $fallback = ''): string
{
    $source = trim($value !== '' ? $value : $fallback);
    if ($source === '' || strlen($source) > 500) {
        return '';
    }
    $parts = parse_url($source);
    if (!is_array($parts)) {
        return '';
    }
    $scheme = strtolower((string) ($parts['scheme'] ?? ''));
    $host = trim((string) ($parts['host'] ?? ''));
    if (!in_array($scheme, ['http', 'https'], true) || $host === '') {
        return '';
    }
    if (str_contains($host, ':') && !str_starts_with($host, '[')) {
        $host = '[' . $host . ']';
    }
    $port = isset($parts['port']) ? ':' . (int) $parts['port'] : '';
    $path = rtrim((string) ($parts['path'] ?? ''), '/');
    return $scheme . '://' . $host . $port . $path;
}

function gateway_join_external_service_url(string $baseUrl, string $route): string
{
    $base = rtrim($baseUrl, '/');
    return $base === '' ? '' : $base . '/' . ltrim($route, '/');
}

function gateway_tunnel_admin_summary(): array
{
    $path = __DIR__ . '/storage/tunnel-runtime.json';
    $text = is_file($path) ? file_get_contents($path) : false;
    $runtime = $text === false ? null : json_decode($text, true);
    if (!is_array($runtime)) {
        $runtime = [];
    }
    $baseUrl = gateway_sanitize_external_service_url((string) ($runtime['baseUrl'] ?? ''));
    if (!str_starts_with($baseUrl, 'https://')) {
        $baseUrl = '';
    }
    $secretLength = strlen((string) ($runtime['secret'] ?? ''));
    $secretConfigured = $secretLength >= 32 && $secretLength <= 512;
    $enabled = ($runtime['enabled'] ?? false) === true;
    $fresh = gateway_tunnel_runtime_is_fresh($runtime);
    return [
        'enabled' => $enabled,
        'configured' => $enabled && $fresh && $baseUrl !== '' && $secretConfigured,
        'stale' => $enabled && !$fresh,
        'baseUrl' => $baseUrl,
        'updatedAt' => substr(trim((string) ($runtime['updatedAt'] ?? '')), 0, 80),
        'secretConfigured' => $secretConfigured,
    ];
}

function gateway_document_relay_health(): array
{
    $summary = ['ok' => false, 'site' => 'https://zifra-plus.ru', 'pollMs' => 3000];
    $keyFile = dirname(__DIR__, 2) . '/lms-runtime/data/program-site-keys.json';
    $keys = is_readable($keyFile) ? json_decode((string) file_get_contents($keyFile), true) : [];
    $secret = (string) ($keys['shop'] ?? '');
    if (!preg_match('/^[a-f0-9]{64}$/D', $secret)) return $summary + ['error' => 'Ключ очереди документов не настроен.'];
    $resource = '/wp-json/ais-document-relay/v1/health';
    $stamp = (string) time(); $nonce = bin2hex(random_bytes(16)); $body = '{}';
    $key = hash_hmac('sha256', 'ais-document-relay-v1:authentication', $secret, true);
    $signature = hash_hmac('sha256', implode("\n", ['POST', $resource, $stamp, $nonce, hash('sha256', $body)]), $key);
    $context = stream_context_create(['http' => ['method' => 'POST', 'timeout' => 8, 'follow_location' => 0,
        'header' => "Content-Type: application/json\r\nX-AIS-Timestamp: $stamp\r\nX-AIS-Nonce: $nonce\r\nX-AIS-Signature: $signature\r\n",
        'content' => $body]]);
    $bytes = @file_get_contents('https://zifra-plus.ru/wp-content/mu-plugins/ais-document-relay.php?action=health', false, $context, 0, 8193);
    $status = $bytes !== false && strlen($bytes) <= 8192 ? json_decode($bytes, true) : null;
    if (!is_array($status) || ($status['ok'] ?? false) !== true || !is_int($status['pdf'] ?? null) || $status['pdf'] < 0) return $summary + ['error' => 'Очередь документов временно недоступна.'];
    return array_merge($summary, ['ok' => true, 'workers' => (int) ($status['workers'] ?? 0), 'pdf' => (int) ($status['pdf'] ?? 0), 'ocr' => (int) ($status['ocr'] ?? 0)]);
}

function gateway_external_services_admin_payload(): array
{
    $settings = gateway_server_settings();
    $tunnel = gateway_tunnel_admin_summary();
    $localGatewayUrl = gateway_sanitize_external_service_url(
        (string) (getenv('AIS_LOCAL_DOCUMENT_SERVICES_ORIGIN') ?: ''),
        'http://127.0.0.1:8081'
    );
    $ocrServiceUrl = gateway_sanitize_external_service_url(
        (string) (getenv('AIS_OCR_SERVICE_URL') ?: ($settings['ocrServiceUrl'] ?? '')),
        'http://127.0.0.1:8083'
    );
    $documentConverterUrl = gateway_sanitize_external_service_url(
        (string) (getenv('ONLYOFFICE_CONVERTER_URL') ?: ($settings['documentConverterUrl'] ?? '')),
        'http://127.0.0.1:8082'
    );
    $documentConverterSourceUrl = gateway_sanitize_external_service_url(
        (string) (getenv('ONLYOFFICE_SOURCE_URL') ?: ($settings['documentConverterSourceUrl'] ?? '')),
        'http://host.docker.internal:19081'
    );
    $converterSecret = (string) (
        getenv('ONLYOFFICE_JWT_SECRET') ?: ($settings['documentConverterJwtSecret'] ?? '')
    );
    return [
        'ok' => true,
        'mode' => 'local-first',
        'localGateway' => [
            'baseUrl' => $localGatewayUrl,
            'healthUrl' => gateway_join_external_service_url(
                $localGatewayUrl,
                '/api/local-document-services/health'
            ),
        ],
        'tunnel' => $tunnel,
        'relay' => gateway_document_relay_health(),
        'recognition' => [
            'serviceUrl' => $ocrServiceUrl,
            'localApiUrl' => gateway_join_external_service_url(
                $localGatewayUrl,
                '/api/students/recognize-documents'
            ),
            'tunnelApiUrl' => gateway_join_external_service_url(
                (string) $tunnel['baseUrl'],
                '/api/students/recognize-documents'
            ),
            'route' => '/api/students/recognize-documents/*',
        ],
        'documentGeneration' => [
            'serviceUrl' => $documentConverterUrl,
            'sourceUrl' => $documentConverterSourceUrl,
            'localApiUrl' => gateway_join_external_service_url(
                $localGatewayUrl,
                '/api/contracts/student-document'
            ),
            'tunnelApiUrl' => gateway_join_external_service_url(
                (string) $tunnel['baseUrl'],
                '/api/contracts/student-document'
            ),
            'routes' => [
                '/api/contracts/student-document',
                '/api/contracts/student-document-preview/*',
            ],
            'accessKeyConfigured' => trim($converterSecret) !== '' ? true : null,
        ],
    ];
}

function gateway_handle_admin_external_services(
    string $method,
    string $path,
    array $currentUser
): void {
    if ($path !== '/api/admin/external-services') {
        return;
    }
    gateway_require_admin($currentUser);
    if ($method !== 'GET') {
        gateway_fail(405, 'Method not allowed');
    }
    gateway_json(200, gateway_external_services_admin_payload());
}

function gateway_document_tunnel_handles(string $method, string $path): bool
{
    if ($method === 'POST' && $path === '/api/contracts/student-document') {
        return true;
    }
    $previewMethods = [
        '/api/contracts/student-document-preview/finalize' => ['POST'],
        '/api/contracts/student-document-preview/editor-start' => ['POST'],
        '/api/contracts/student-document-preview/editor-save' => ['POST'],
        '/api/contracts/student-document-preview/editor-discard' => ['POST'],
        '/api/contracts/student-document-preview/editor-refresh' => ['POST'],
        '/api/contracts/student-document-preview/cancel' => ['POST'],
        '/api/contracts/student-document-preview/abort-generation' => ['POST'],
        '/api/contracts/student-document-preview/editor-page' => ['GET'],
        '/api/contracts/student-document-preview/editor-file' => ['GET', 'HEAD'],
        '/api/contracts/student-document-preview/editor-callback' => ['POST'],
    ];
    return in_array($method, $previewMethods[$path] ?? [], true);
}

function gateway_run_document_operation(bool $documentRequest, callable $operation): array
{
    // A long generation must not hold the PHP session lock: its cancel request uses the same session.
    $released = $documentRequest && session_status() === PHP_SESSION_ACTIVE;
    if ($released) session_write_close();
    try {
        return $operation();
    } finally {
        if ($released) ais_auth_start_session();
    }
}

function gateway_document_editor_control_requires_tunnel(string $method, string $path): bool
{
    return $method === 'POST' && in_array($path, [
        '/api/contracts/student-document-preview/editor-save',
        '/api/contracts/student-document-preview/editor-discard',
        '/api/contracts/student-document-preview/editor-refresh',
    ], true);
}

function gateway_document_compute_uses_queue(string $method, string $path, string $affinity): bool
{
    // Existing preview/editor sessions remain on their original backend. New compute never needs an inbound tunnel.
    return ($affinity === '' && $method === 'POST' && $path === '/api/contracts/student-document')
        || str_starts_with($path, '/api/students/recognize-documents/')
        || $path === '/api/local-document-services/health';
}

function gateway_response_header(array $response, string $expectedName): string
{
    foreach (($response['headers'] ?? []) as $name => $value) {
        if (strcasecmp((string) $name, $expectedName) === 0 && is_scalar($value)) {
            return trim((string) $value);
        }
    }
    return '';
}

function gateway_document_preview_request_token(
    string $method,
    string $path,
    string $body,
    string $queryToken = ''
): string
{
    if (!str_starts_with($path, '/api/contracts/student-document-preview/')) {
        return '';
    }
    $token = '';
    if (in_array($path, [
        '/api/contracts/student-document-preview/editor-page',
        '/api/contracts/student-document-preview/editor-file',
        '/api/contracts/student-document-preview/editor-callback',
    ], true)) {
        $token = trim($queryToken);
    } elseif ($method === 'POST' && strlen($body) <= 8192) {
        $payload = json_decode($body, true);
        $token = is_array($payload) ? trim((string) ($payload['previewToken'] ?? '')) : '';
    }
    return preg_match('/^[A-Za-z0-9_-]{32}$/D', $token) === 1 ? $token : '';
}

function gateway_document_preview_affinities(?int $now = null): array
{
    $currentTimestamp = $now ?? time();
    $stored = is_array($_SESSION['ais_document_preview_affinity'] ?? null)
        ? $_SESSION['ais_document_preview_affinity']
        : [];
    $affinities = [];
    foreach ($stored as $tokenHash => $item) {
        $backend = is_array($item) ? (string) ($item['backend'] ?? '') : '';
        $expiresAt = is_array($item) ? (int) ($item['expiresAt'] ?? 0) : 0;
        if (
            preg_match('/^[a-f0-9]{64}$/D', (string) $tokenHash) === 1
            && in_array($backend, ['server', 'tunnel'], true)
            && $expiresAt > $currentTimestamp
        ) {
            $affinities[(string) $tokenHash] = [
                'backend' => $backend,
                'expiresAt' => $expiresAt,
            ];
        }
    }
    uasort($affinities, static fn (array $left, array $right): int =>
        $right['expiresAt'] <=> $left['expiresAt']
    );
    $affinities = array_slice(
        $affinities,
        0,
        AIS_DOCUMENT_PREVIEW_AFFINITY_MAX_TOKENS,
        true
    );
    if ($affinities === []) {
        unset($_SESSION['ais_document_preview_affinity']);
    } else {
        $_SESSION['ais_document_preview_affinity'] = $affinities;
    }
    return $affinities;
}

function gateway_document_preview_affinity_backend(string $token): string
{
    if (preg_match('/^[A-Za-z0-9_-]{32}$/D', $token) !== 1) {
        return '';
    }
    $affinities = gateway_document_preview_affinities();
    return (string) ($affinities[hash('sha256', $token)]['backend'] ?? '');
}

function gateway_set_document_preview_affinity(string $token, string $backend): void
{
    if (
        preg_match('/^[A-Za-z0-9_-]{32}$/D', $token) !== 1
        || !in_array($backend, ['server', 'tunnel'], true)
    ) {
        return;
    }
    $affinities = gateway_document_preview_affinities();
    $affinities[hash('sha256', $token)] = [
        'backend' => $backend,
        'expiresAt' => time() + AIS_DOCUMENT_PREVIEW_AFFINITY_TTL_SECONDS,
    ];
    $_SESSION['ais_document_preview_affinity'] = $affinities;
    gateway_document_preview_affinities();
}

function gateway_clear_document_preview_affinity(string $token): void
{
    if (preg_match('/^[A-Za-z0-9_-]{32}$/D', $token) !== 1) {
        return;
    }
    $affinities = gateway_document_preview_affinities();
    unset($affinities[hash('sha256', $token)]);
    if ($affinities === []) {
        unset($_SESSION['ais_document_preview_affinity']);
    } else {
        $_SESSION['ais_document_preview_affinity'] = $affinities;
    }
}

function gateway_track_document_preview_affinity(
    string $method,
    string $path,
    string $body,
    array $response,
    string $backend
): void {
    if (!gateway_document_tunnel_handles($method, $path)) {
        return;
    }
    $status = (int) ($response['status'] ?? 0);
    if ($status < 200 || $status >= 400 || $status === 202) {
        return;
    }
    $createdToken = gateway_response_header($response, 'X-Document-Preview-Token');
    if ($createdToken !== '') {
        gateway_set_document_preview_affinity($createdToken, $backend);
    }
    $controlToken = gateway_document_preview_request_token($method, $path, $body);
    if ($controlToken === '') {
        return;
    }
    if (in_array($path, [
        '/api/contracts/student-document-preview/finalize',
        '/api/contracts/student-document-preview/cancel',
    ], true)) {
        gateway_clear_document_preview_affinity($controlToken);
        return;
    }
    gateway_set_document_preview_affinity($controlToken, $backend);
}

function gateway_tunnel_handles(string $method, string $path): bool
{
    if ($method === 'GET' && $path === '/api/advertising/catalog' && ($_GET['format'] ?? '') === 'insales') return true;
    // Poll the same local worker that prepares/publishes the program.
    if ($method === 'GET' && $path === '/api/program-sites/progress') return true;
    // Sample certificates require the same local PDF and image services as issued documents.
    if ($method === 'POST' && in_array($path, ['/api/program-sites/prepare', '/api/program-sites/publish', '/api/program-sites/preview-variant', '/api/program-sites/add-variant'], true)) {
        return true;
    }
    if (
        $path === '/api/advertising/sites'
        && in_array($method, ['GET', 'POST'], true)
    ) {
        return true;
    }
    if (
        $path === '/api/local-document-services/health'
        && in_array($method, ['GET', 'HEAD'], true)
    ) {
        return true;
    }
    if (
        in_array($method, ['GET', 'HEAD', 'POST'], true)
        && (
            $path === '/api/students/import-database'
            || str_starts_with($path, '/api/students/import-database/')
            || $path === '/api/students/export-database'
            || str_starts_with($path, '/api/students/export-database/')
        )
    ) {
        return true;
    }
    if ($path === '/api/photos' && in_array($method, ['POST', 'DELETE'], true)) {
        return true;
    }
    if ($path === '/api/student-photo' && in_array($method, ['GET', 'HEAD'], true)) {
        return true;
    }
    if ($method === 'POST' && str_starts_with($path, '/api/local-documents/')) {
        return true;
    }
    if (gateway_document_tunnel_handles($method, $path)) {
        return true;
    }
    return in_array($method, ['GET', 'HEAD', 'POST'], true)
        && str_starts_with($path, '/api/students/recognize-documents/');
}

function gateway_parse_tunnel_response_headers(array $lines): array
{
    $headers = [];
    foreach ($lines as $line) {
        $separator = strpos((string) $line, ':');
        if ($separator === false) {
            continue;
        }
        $name = trim(substr((string) $line, 0, $separator));
        $value = trim(substr((string) $line, $separator + 1));
        if ($name !== '' && $value !== '') {
            $headers[$name] = $value;
        }
    }
    return $headers;
}

function gateway_run_tunnel(
    array $settings,
    string $url,
    string $method,
    array $headers,
    string $body
): array {
    $target = $settings['baseUrl'] . '/' . ltrim($url, '/');
    $outgoingHeaders = [];
    $blocked = [
        'connection',
        'content-length',
        'cookie',
        'host',
        'transfer-encoding',
        'x-ais-gateway-token',
        'x-forwarded-host',
        'x-forwarded-proto',
    ];
    foreach ($headers as $name => $value) {
        if (!in_array(strtolower((string) $name), $blocked, true) && is_scalar($value)) {
            $outgoingHeaders[] = (string) $name . ': ' . (string) $value;
        }
    }
    $originalHost = preg_replace(
        '/[\r\n].*$/s',
        '',
        trim((string) ($headers['host'] ?? ($_SERVER['HTTP_HOST'] ?? '')))
    );
    if ($originalHost !== '') {
        $outgoingHeaders[] = 'X-Forwarded-Host: ' . $originalHost;
    }
    $outgoingHeaders[] = 'X-Forwarded-Proto: https';
    $outgoingHeaders[] = 'X-AIS-Gateway-Token: ' . $settings['secret'];

    if (function_exists('curl_init')) {
        $responseHeaders = [];
        $curl = curl_init($target);
        if ($curl === false) {
            throw new RuntimeException('Не удалось подготовить туннельный запрос.');
        }
        curl_setopt_array($curl, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $outgoingHeaders,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => AIS_TUNNEL_CONNECT_TIMEOUT_SECONDS,
            CURLOPT_TIMEOUT => AIS_GATEWAY_TIMEOUT_SECONDS,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_HEADERFUNCTION => static function ($handle, string $line) use (&$responseHeaders): int {
                $trimmed = trim($line);
                if (str_starts_with($trimmed, 'HTTP/')) {
                    $responseHeaders = [];
                } elseif ($trimmed !== '') {
                    $responseHeaders[] = $trimmed;
                }
                return strlen($line);
            },
        ]);
        if ($method === 'HEAD') {
            curl_setopt($curl, CURLOPT_NOBODY, true);
        } elseif ($method !== 'GET' || $body !== '') {
            curl_setopt($curl, CURLOPT_POSTFIELDS, $body);
        }
        $responseBody = curl_exec($curl);
        if ($responseBody === false) {
            $message = curl_error($curl);
            $connectTime = (float) curl_getinfo($curl, CURLINFO_CONNECT_TIME);
            curl_close($curl);
            if ($connectTime <= 0.0) {
                throw new GatewayTunnelUnavailableException(
                    $message !== '' ? $message : 'Туннель не ответил.'
                );
            }
            throw new RuntimeException($message !== '' ? $message : 'Туннель не ответил.');
        }
        $status = (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
        curl_close($curl);
        return [
            'status' => $status > 0 ? $status : 502,
            'headers' => gateway_parse_tunnel_response_headers($responseHeaders),
            'body' => (string) $responseBody,
        ];
    }

    $context = stream_context_create([
        'http' => [
            'method' => $method,
            'header' => implode("\r\n", $outgoingHeaders),
            'content' => in_array($method, ['GET', 'HEAD'], true) ? '' : $body,
            'ignore_errors' => true,
            'follow_location' => 0,
            'max_redirects' => 0,
            'timeout' => AIS_GATEWAY_TIMEOUT_SECONDS,
        ],
        'ssl' => ['verify_peer' => true, 'verify_peer_name' => true],
    ]);
    $responseBody = @file_get_contents($target, false, $context);
    $responseLines = isset($http_response_header) && is_array($http_response_header)
        ? $http_response_header
        : [];
    if ($responseBody === false && $responseLines === []) {
        throw new RuntimeException('Туннель не ответил.');
    }
    $status = 502;
    foreach ($responseLines as $line) {
        if (preg_match('#^HTTP/\S+\s+(\d{3})#i', (string) $line, $matches)) {
            $status = (int) $matches[1];
        }
    }
    return [
        'status' => $status,
        'headers' => gateway_parse_tunnel_response_headers($responseLines),
        'body' => $method === 'HEAD' ? '' : (string) $responseBody,
    ];
}

function gateway_server_settings(): array
{
    $path = __DIR__ . '/storage/server-settings.json';
    $text = is_file($path) ? file_get_contents($path) : false;
    $settings = $text === false ? null : json_decode($text, true);
    return is_array($settings) ? $settings : [];
}

function gateway_parse_connection_string(string $value): array
{
    $result = [];
    preg_match_all('/(?:^|;)\s*([^=;]+)\s*=\s*(\{[^}]*\}|[^;]*)/', $value, $matches, PREG_SET_ORDER);
    foreach ($matches as $match) {
        $key = strtolower(trim((string) $match[1]));
        $item = trim((string) $match[2]);
        if (str_starts_with($item, '{') && str_ends_with($item, '}')) {
            $item = substr($item, 1, -1);
        }
        $result[$key] = $item;
    }
    return $result;
}

function gateway_application_date(string $value, string $label): DateTimeImmutable
{
    $date = DateTimeImmutable::createFromFormat('!Y-m-d', $value);
    $errors = DateTimeImmutable::getLastErrors();
    if (
        !$date
        || (is_array($errors) && ($errors['warning_count'] > 0 || $errors['error_count'] > 0))
        || $date->format('Y-m-d') !== $value
    ) {
        throw new InvalidArgumentException('Некорректная дата ' . $label . '.');
    }
    return $date;
}

function gateway_query_store_applications(array $filters): array
{
    $settings = gateway_server_settings();
    $connection = gateway_parse_connection_string((string) (
        $settings['studentApplicationsMySqlConnectionString'] ?? ''
    ));
    $host = trim((string) ($connection['server'] ?? $connection['host'] ?? ''));
    $database = trim((string) ($connection['database'] ?? ''));
    $user = trim((string) ($connection['uid'] ?? $connection['user'] ?? ''));
    $password = (string) ($connection['pwd'] ?? $connection['password'] ?? '');
    if ($host === '' || $database === '' || $user === '' || $password === '') {
        throw new RuntimeException('Не настроено подключение к базе заявок.');
    }

    $dateFrom = gateway_application_date(trim((string) ($filters['dateFrom'] ?? '')), 'начала');
    $dateTo = gateway_application_date(trim((string) ($filters['dateTo'] ?? '')), 'окончания');
    if ($dateFrom > $dateTo) {
        throw new InvalidArgumentException('Дата начала периода не может быть позже даты окончания.');
    }
    $programName = mb_substr(trim((string) ($filters['programName'] ?? '')), 0, 300, 'UTF-8');
    $productId = mb_substr(trim((string) ($filters['productId'] ?? '')), 0, 80, 'UTF-8');
    $onlyPaid = !empty($filters['onlyPaid']);

    $query = <<<'SQL'
SELECT *
FROM (
  SELECT DISTINCTROW
    DATE_FORMAT(t_opl.date_created, '%d.%m.%Y %H:%i:%s') AS `Дата`,
    IFNULL(bn.meta_value, '') AS `ФИО`,
    CONCAT(
      t_opl.order_id, ' ',
      IF(
        os.status IN ('wc-completed', 'wc-processing') AND os.total_sales > 0,
        CONCAT('опл ', IFNULL(itotal.meta_value, '')),
        ''
      ),
      ' ',
      IFNULL(coup.order_item_name, '')
    ) AS `Заказ (оплата)`,
    CONCAT(oi.order_item_name, ' [', IFNULL(iprod.meta_value, ''), ']') AS `Программа`,
    IFNULL(bp.meta_value, '') AS `Телефон`,
    IFNULL(be.meta_value, '') AS `Email`,
    IFNULL(bcity.meta_value, '') AS `Город`,
    IFNULL(bcomp.meta_value, '') AS `Организация`,
    IFNULL(baddr1.meta_value, '') AS `Должность`,
    IFNULL(baddr2.meta_value, '') AS `Источник`,
    IFNULL(bcomm.post_excerpt, '') AS `Примечание`,
    IFNULL(coup.order_item_name, '') AS source_coupon,
    t_opl.date_created,
    t_opl.order_id AS source_order_id,
    oi.order_item_id AS source_line_item_id,
    IFNULL(iprod.meta_value, '') AS source_product_id,
    IF(
      os.status IN ('wc-completed', 'wc-processing') AND os.total_sales > 0,
      1,
      0
    ) AS source_is_paid,
    IF(
      os.status IN ('wc-completed', 'wc-processing') AND os.total_sales > 0,
      IFNULL(itotal.meta_value, 0),
      0
    ) AS source_payment_amount,
    ROUND(NULLIF(itotal.meta_value, '') + COALESCE(ais_tax.meta_value, 0), 2) AS source_order_amount,
    ROUND(NULLIF(ais_base.meta_value, '') + COALESCE(ais_base_tax.meta_value, 0), 2) AS source_order_subtotal
  FROM wp_wc_order_product_lookup AS t_opl
  INNER JOIN wp_wc_order_stats os
    ON t_opl.order_id = os.order_id
  INNER JOIN wp_woocommerce_order_items oi
    ON t_opl.order_item_id = oi.order_item_id
    AND oi.order_item_type = 'line_item'
  LEFT JOIN wp_woocommerce_order_itemmeta iprod
    ON oi.order_item_id = iprod.order_item_id
    AND iprod.meta_key = '_product_id'
  LEFT JOIN wp_woocommerce_order_itemmeta itotal
    ON oi.order_item_id = itotal.order_item_id
    AND itotal.meta_key = '_line_total'
  LEFT JOIN wp_woocommerce_order_itemmeta ais_tax ON oi.order_item_id = ais_tax.order_item_id AND ais_tax.meta_key = '_line_tax'
  LEFT JOIN wp_woocommerce_order_itemmeta ais_base ON oi.order_item_id = ais_base.order_item_id AND ais_base.meta_key = '_line_subtotal'
  LEFT JOIN wp_woocommerce_order_itemmeta ais_base_tax ON oi.order_item_id = ais_base_tax.order_item_id AND ais_base_tax.meta_key = '_line_subtotal_tax'
  LEFT JOIN wp_postmeta bn
    ON t_opl.order_id = bn.post_id
    AND bn.meta_key = '_billing_first_name'
  LEFT JOIN wp_postmeta bp
    ON t_opl.order_id = bp.post_id
    AND bp.meta_key = '_billing_phone'
  LEFT JOIN wp_postmeta be
    ON t_opl.order_id = be.post_id
    AND be.meta_key = '_billing_email'
  LEFT JOIN wp_postmeta bcity
    ON t_opl.order_id = bcity.post_id
    AND bcity.meta_key = '_billing_city'
  LEFT JOIN wp_postmeta bcomp
    ON t_opl.order_id = bcomp.post_id
    AND bcomp.meta_key = '_billing_company'
  LEFT JOIN wp_postmeta baddr1
    ON t_opl.order_id = baddr1.post_id
    AND baddr1.meta_key = '_billing_address_1'
  LEFT JOIN wp_postmeta baddr2
    ON t_opl.order_id = baddr2.post_id
    AND baddr2.meta_key = '_billing_address_2'
  LEFT JOIN wp_posts bcomm
    ON t_opl.order_id = bcomm.id
    AND bcomm.post_excerpt != ''
  LEFT JOIN wp_woocommerce_order_items coup
    ON t_opl.order_id = coup.order_id
    AND coup.order_item_type = 'coupon'
) AS t_all
WHERE date_created >= ?
  AND date_created < ?
SQL;
    $parameters = [$dateFrom->format('Y-m-d'), $dateTo->modify('+1 day')->format('Y-m-d')];
    if ($productId !== '' && $programName !== '') {
        $query .= ' AND (source_product_id = ? OR `Программа` LIKE ?)';
        $parameters[] = $productId;
        $parameters[] = '%' . $programName . '%';
    } elseif ($productId !== '') {
        $query .= ' AND source_product_id = ?';
        $parameters[] = $productId;
    } elseif ($programName !== '') {
        $query .= ' AND `Программа` LIKE ?';
        $parameters[] = '%' . $programName . '%';
    }
    if ($onlyPaid) {
        $query .= ' AND source_is_paid = 1';
    }
    $query .= ' ORDER BY source_order_id DESC, source_line_item_id LIMIT 5000';

    $candidateHosts = preg_match('/\.timeweb\.ru$/i', $host)
        ? array_values(array_unique(['localhost', $host]))
        : [$host];
    $pdo = null;
    $lastConnectionError = null;
    foreach ($candidateHosts as $candidateHost) {
        try {
            $pdo = new PDO(
                'mysql:host=' . $candidateHost . ';dbname=' . $database . ';charset=utf8mb4',
                $user,
                $password,
                [
                    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                    PDO::ATTR_TIMEOUT => 30,
                    PDO::ATTR_EMULATE_PREPARES => true,
                ]
            );
            break;
        } catch (PDOException $error) {
            $lastConnectionError = $error;
        }
    }
    if (!$pdo instanceof PDO) {
        throw $lastConnectionError ?? new RuntimeException('Не удалось подключиться к базе заявок.');
    }
    $statement = $pdo->prepare($query);
    $statement->execute($parameters);
    $rows = [];
    while ($row = $statement->fetch()) {
        $orderId = (string) ($row['source_order_id'] ?? '');
        $lineItemId = (string) ($row['source_line_item_id'] ?? '');
        $dateCreated = new DateTimeImmutable((string) ($row['date_created'] ?? 'now'));
        $rows[] = [
            'id' => $orderId . '-' . $lineItemId,
            'date' => (string) ($row['Дата'] ?? ''),
            'dateCreated' => $dateCreated->format('Y-m-d\TH:i:s'),
            'name' => (string) ($row['ФИО'] ?? ''),
            'order' => (string) ($row['Заказ (оплата)'] ?? ''),
            'orderId' => $orderId,
            'program' => (string) ($row['Программа'] ?? ''),
            'productId' => (string) ($row['source_product_id'] ?? ''),
            'phone' => (string) ($row['Телефон'] ?? ''),
            'email' => (string) ($row['Email'] ?? ''),
            'city' => (string) ($row['Город'] ?? ''),
            'organization' => (string) ($row['Организация'] ?? ''),
            'position' => (string) ($row['Должность'] ?? ''),
            'source' => (string) ($row['Источник'] ?? ''),
            'note' => (string) ($row['Примечание'] ?? ''),
            'paid' => (int) ($row['source_is_paid'] ?? 0) === 1,
            'coupon' => (string) ($row['source_coupon'] ?? ''),
            'shopAmount' => isset($row['source_order_amount']) ? (float) $row['source_order_amount'] : null,
            'shopSubtotal' => isset($row['source_order_subtotal']) ? (float) $row['source_order_subtotal'] : null,
            'paymentAmount' => (float) ($row['source_payment_amount'] ?? 0),
            'sourceType' => 'mysql',
        ];
    }
    return ['rows' => $rows, 'truncated' => count($rows) >= 5000];
}

function gateway_handle_application_query(array $headers, string $body): void
{
    $filters = json_decode($body, true);
    if (!is_array($filters)) {
        gateway_fail(400, 'Некорректный JSON в запросе.');
    }
    $rows = [];
    $warnings = [];
    $truncated = false;
    $nodeResponse = gateway_run_node(
        '/api/students/import-applications/query',
        'POST',
        $headers,
        $body
    );
    if ($nodeResponse['status'] >= 200 && $nodeResponse['status'] < 300) {
        $payload = json_decode($nodeResponse['body'], true);
        if (is_array($payload)) {
            $rows = array_values(is_array($payload['rows'] ?? null) ? $payload['rows'] : []);
            $warnings = array_values(array_filter(
                is_array($payload['warnings'] ?? null) ? $payload['warnings'] : [],
                static fn ($warning): bool => !str_starts_with((string) $warning, 'База сайта:')
            ));
            $truncated = !empty($payload['truncated']);
        }
    } else {
        $payload = json_decode($nodeResponse['body'], true);
        $warnings[] = (string) ($payload['error'] ?? 'Электронная почта недоступна.');
    }

    try {
        $store = gateway_query_store_applications($filters);
        $rows = array_merge($rows, $store['rows']);
        $truncated = $truncated || $store['truncated'];
    } catch (Throwable $error) {
        $warnings[] = 'База сайта: ' . $error->getMessage();
    }
    if ($rows === [] && $warnings !== []) {
        gateway_fail(400, implode("\n", $warnings));
    }

    usort($rows, static function (array $left, array $right): int {
        return strcmp((string) ($right['dateCreated'] ?? ''), (string) ($left['dateCreated'] ?? ''))
            ?: strcmp((string) ($right['id'] ?? ''), (string) ($left['id'] ?? ''));
    });
    $unique = [];
    $seen = [];
    foreach ($rows as $row) {
        $key = implode("\0", [
            (string) ($row['sourceType'] ?? 'mysql'),
            (string) ($row['orderId'] ?? ''),
            (string) ($row['productId'] ?? ''),
            (string) ($row['id'] ?? ''),
        ]);
        if (isset($seen[$key])) {
            continue;
        }
        $seen[$key] = true;
        $unique[] = $row;
    }
    gateway_json(200, [
        'rows' => $unique,
        'total' => count($unique),
        'truncated' => $truncated,
        'warnings' => array_values(array_unique($warnings)),
    ]);
}

function gateway_record_locks_pdo(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) {
        return $pdo;
    }
    $settings = gateway_server_settings();
    $environmentConnection = trim((string) (getenv('AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING') ?: ''));
    $dedicatedConnection = trim((string) ($settings['sharedRecordLocksMySqlConnectionString'] ?? ''));
    $useApplicationsConnection = ($settings['sharedRecordLocksMySqlUseApplicationsConnection'] ?? true) !== false;
    if ($environmentConnection !== '' || $dedicatedConnection !== '' || $useApplicationsConnection) {
        $connection = gateway_parse_connection_string(
            $environmentConnection !== ''
                ? $environmentConnection
                : ($dedicatedConnection !== ''
                    ? $dedicatedConnection
                    : (string) ($settings['studentApplicationsMySqlConnectionString'] ?? ''))
        );
    } else {
        $connection = [
            'host' => (string) ($settings['sharedRecordLocksMySqlHost'] ?? ''),
            'port' => (string) ($settings['sharedRecordLocksMySqlPort'] ?? '3306'),
            'database' => (string) ($settings['sharedRecordLocksMySqlDatabase'] ?? ''),
            'user' => (string) ($settings['sharedRecordLocksMySqlUser'] ?? ''),
            'password' => (string) ($settings['sharedRecordLocksMySqlPassword'] ?? ''),
        ];
    }
    $host = trim((string) ($connection['server'] ?? $connection['host'] ?? ''));
    $database = trim((string) ($connection['database'] ?? ''));
    $user = trim((string) ($connection['uid'] ?? $connection['user'] ?? ''));
    $password = (string) ($connection['pwd'] ?? $connection['password'] ?? '');
    $port = max(1, (int) ($connection['port'] ?? 3306));
    if ($host === '' || $database === '' || $user === '' || $password === '') {
        throw new RuntimeException('Не настроено подключение MySQL для блокировок записей.');
    }
    $candidateHosts = preg_match('/\.timeweb\.ru$/i', $host)
        ? array_values(array_unique(['127.0.0.1', 'localhost', $host]))
        : [$host];
    $lastError = null;
    foreach ($candidateHosts as $candidateHost) {
        try {
            $pdo = new PDO(
                'mysql:host=' . $candidateHost . ';port=' . $port . ';dbname=' . $database . ';charset=utf8mb4',
                $user,
                $password,
                [
                    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
                    PDO::ATTR_TIMEOUT => 10,
                    PDO::ATTR_EMULATE_PREPARES => true,
                ]
            );
            $pdo->exec("SET time_zone = '+00:00'");
            return $pdo;
        } catch (PDOException $error) {
            $lastError = $error;
            $pdo = null;
        }
    }
    throw $lastError ?? new RuntimeException('Не удалось подключиться к MySQL блокировок.');
}

function gateway_shared_state_key(): string
{
    $key = trim((string) (getenv('AIS_SHARED_STATE_KEY') ?: 'main'));
    return substr($key !== '' ? $key : 'main', 0, 64);
}

function gateway_shared_state_ensure_tables(PDO $pdo): void
{
    $pdo->exec(<<<'SQL'
CREATE TABLE IF NOT EXISTS ais_shared_state_meta (
  state_key VARCHAR(64) NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL,
  updated_by VARCHAR(160) NOT NULL DEFAULT '',
  PRIMARY KEY (state_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
SQL);
    $pdo->exec(<<<'SQL'
CREATE TABLE IF NOT EXISTS ais_shared_state_entries (
  state_key VARCHAR(64) NOT NULL,
  entry_type VARCHAR(32) NOT NULL,
  group_name VARCHAR(120) NOT NULL DEFAULT '',
  item_key VARCHAR(191) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  data_json LONGTEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (state_key, entry_type, group_name, item_key),
  KEY ais_shared_state_entries_order (state_key, entry_type, group_name, sort_order)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
SQL);
}

function gateway_shared_state_meta(PDO $pdo, bool $forUpdate = false): ?array
{
    $sql = 'SELECT revision, updated_at, updated_by FROM ais_shared_state_meta WHERE state_key = ?'
        . ($forUpdate ? ' FOR UPDATE' : ' LIMIT 1');
    $statement = $pdo->prepare($sql);
    try {
        $statement->execute([gateway_shared_state_key()]);
    } catch (PDOException $error) {
        if ((int) ($error->errorInfo[1] ?? 0) !== 1146) {
            throw $error;
        }
        gateway_shared_state_ensure_tables($pdo);
        $statement = $pdo->prepare($sql);
        $statement->execute([gateway_shared_state_key()]);
    }
    $row = $statement->fetch();
    return is_array($row) ? $row : null;
}

function gateway_shared_state_decode_value(mixed $value): mixed
{
    $decoded = json_decode((string) $value, true, 512, JSON_THROW_ON_ERROR);
    return $decoded;
}

// Google polls the committed shared database. Never return names, contacts or editable records.
function gateway_partner_registry_pending(array $contracts, array $confirmed): array
{
    $seen = array_fill_keys($confirmed, true);
    $pending = [];
    foreach ($contracts as $contract) {
        $id = $contract['partnerApplicationKey'] ?? null;
        if (!is_string($id) || !preg_match('/^[a-f0-9]{64}$/D', $id) || isset($seen[$id])) continue;
        $pending[] = $id;
        $seen[$id] = true;
    }
    return $pending;
}

function gateway_partner_registry_sync(string $body): void
{
    if (gateway_database_demo_mode_enabled()) gateway_database_demo_mode_fail();
    $input = json_decode($body, true);
    $token = $input['token'] ?? null;
    if (!is_string($token) || !preg_match('/^[a-f0-9]{64}$/D', $token)) {
        gateway_fail(401, 'Требуется подключение Google Таблицы.');
    }
    $key = gateway_shared_state_key();
    $hash = hash('sha256', $token);
    $pdo = gateway_record_locks_pdo();
    if (isset($input['pair'])) {
        $pair = $input['pair'];
        if (!is_string($pair) || !preg_match('/^[a-f0-9]{64}$/D', $pair)) gateway_fail(400, 'Неверный код.');
        $bind = $pdo->prepare("UPDATE ais_partner_registry_sync SET access_hash=?, pair_hash='', pair_until=0,
            last_seen=0, checked_revision=-1, unresolved=0
            WHERE state_key=? AND pair_hash=? AND pair_until>UNIX_TIMESTAMP()");
        $bind->execute([$hash, $key, hash('sha256', $pair)]);
        if ($bind->rowCount() !== 1) gateway_fail(403, 'Срок действия кода истёк.');
        gateway_json(200, ['connected' => true]);
    }
    $query = $pdo->prepare('SELECT checked_revision, confirmed FROM ais_partner_registry_sync
        WHERE state_key=? AND access_hash=?');
    $query->execute([$key, $hash]);
    $sync = $query->fetch();
    if (!$sync) gateway_json(403, ['revoked' => true]);
    $meta = gateway_shared_state_meta($pdo);
    if (!$meta) gateway_fail(503, 'Общая база недоступна.');
    $revision = (int) $meta['revision'];
    $confirmed = json_decode($sync['confirmed'], true, 512, JSON_THROW_ON_ERROR);
    $pending = [];
    if ((int) $sync['checked_revision'] !== $revision) {
        $pending = gateway_partner_registry_pending(gateway_shared_state_read_collection($pdo, 'contracts'), $confirmed);
    }
    // Acknowledge only IDs observed in saved contracts, after Google verified the checkbox.
    $missing = 0;
    if (isset($input['done'])) {
        if (!is_array($input['done']) || count($input['done']) > 100) gateway_fail(400, 'Неверное подтверждение.');
        $done = array_intersect($pending, array_filter($input['done'], 'is_string'));
        $confirmed = array_merge($confirmed, array_values($done));
        $pending = array_values(array_diff($pending, $done));
        $missing = max(0, min(100, (int) ($input['checked'] ?? 0)) - count($done));
    }
    $save = $pdo->prepare('UPDATE ais_partner_registry_sync
        SET checked_revision=?, last_seen=UNIX_TIMESTAMP(), confirmed=?, unresolved=?
        WHERE state_key=? AND access_hash=?');
    $save->execute([$pending ? -1 : $revision, json_encode($confirmed, JSON_THROW_ON_ERROR),
        isset($input['done']) || !$pending ? $missing : count($pending), $key, $hash]);
    gateway_json(200, ['pending' => array_slice($pending, 0, 100)]);
}

function gateway_shared_state_read_collection(PDO $pdo, string $collection): array
{
    $sql = <<<'SQL'
SELECT entry_type, item_key, sort_order, data_json
FROM ais_shared_state_entries
WHERE state_key = ?
  AND group_name = ?
  AND entry_type IN ('collection_meta', 'collection_replace', 'collection')
ORDER BY entry_type, sort_order, item_key
SQL;
    for ($attempt = 0; $attempt < 4; $attempt++) {
        $metaBefore = gateway_shared_state_meta($pdo);
        if ($metaBefore === null) {
            throw new RuntimeException('Общая база АИС ещё не создана.');
        }
        $statement = $pdo->prepare($sql);
        try {
            $statement->execute([gateway_shared_state_key(), $collection]);
        } catch (PDOException $error) {
            if ((int) ($error->errorInfo[1] ?? 0) !== 1146) {
                throw $error;
            }
            gateway_shared_state_ensure_tables($pdo);
            throw new RuntimeException('Общая база АИС ещё не создана.', 0, $error);
        }
        $rows = $statement->fetchAll();
        $metaAfter = gateway_shared_state_meta($pdo);
        if (
            $metaAfter === null
            || (int) ($metaBefore['revision'] ?? 0) !== (int) ($metaAfter['revision'] ?? 0)
        ) {
            continue;
        }
        if (!$rows) {
            throw new RuntimeException('В общей базе отсутствует раздел сотрудников.');
        }
        $items = [];
        $replacement = null;
        foreach ($rows as $row) {
            $type = (string) ($row['entry_type'] ?? '');
            if ($type === 'collection_replace') {
                $value = gateway_shared_state_decode_value($row['data_json'] ?? '[]');
                $replacement = is_array($value) ? array_values($value) : [];
            } elseif ($type === 'collection') {
                $items[] = [
                    'order' => (int) ($row['sort_order'] ?? 0),
                    'key' => (string) ($row['item_key'] ?? ''),
                    'value' => gateway_shared_state_decode_value($row['data_json'] ?? 'null'),
                ];
            }
        }
        if (is_array($replacement)) {
            return $collection === 'contracts'
                ? gateway_normalize_employee_contract_expiration_rows($replacement)
                : $replacement;
        }
        usort($items, static fn (array $left, array $right): int =>
            $left['order'] <=> $right['order'] ?: strcmp((string) $left['key'], (string) $right['key'])
        );
        $result = array_values(array_map(
            static fn (array $item): mixed => $item['value'],
            $items
        ));
        return $collection === 'contracts'
            ? gateway_normalize_employee_contract_expiration_rows($result)
            : $result;
    }
    throw new RuntimeException('Общая база изменилась во время проверки реквизитов СДО. Повторите вход.');
}

function gateway_shared_state_read_data(PDO $pdo): array
{
    $statement = $pdo->prepare(<<<'SQL'
SELECT entry_type, group_name, item_key, sort_order, data_json
FROM ais_shared_state_entries
WHERE state_key = ?
ORDER BY entry_type, group_name, sort_order, item_key
SQL);
    $statement->execute([gateway_shared_state_key()]);
    $data = ['collections' => [], 'dictionaries' => [], 'meta' => []];
    $collections = [];
    $replacements = [];
    while ($row = $statement->fetch()) {
        $type = (string) ($row['entry_type'] ?? '');
        $group = (string) ($row['group_name'] ?? '');
        $key = (string) ($row['item_key'] ?? '');
        if ($type === 'collection_meta') {
            $collections[$group] ??= [];
            continue;
        }
        if ($type === 'collection_replace') {
            $replacements[$group] = gateway_shared_state_decode_value($row['data_json'] ?? '[]');
            continue;
        }
        if ($type === 'collection') {
            $collections[$group] ??= [];
            $collections[$group][] = [
                'order' => (int) ($row['sort_order'] ?? 0),
                'key' => $key,
                'value' => gateway_shared_state_decode_value($row['data_json'] ?? 'null'),
            ];
            continue;
        }
        if ($type === 'dictionary') {
            $data['dictionaries'][$key] = gateway_shared_state_decode_value($row['data_json'] ?? 'null');
        } elseif ($type === 'meta') {
            $data['meta'][$key] = gateway_shared_state_decode_value($row['data_json'] ?? 'null');
        } elseif ($type === 'root') {
            $data[$key] = gateway_shared_state_decode_value($row['data_json'] ?? 'null');
        }
    }
    foreach ($collections as $name => $items) {
        usort($items, static fn (array $left, array $right): int =>
            $left['order'] <=> $right['order'] ?: strcmp((string) $left['key'], (string) $right['key'])
        );
        $data['collections'][$name] = array_map(
            static fn (array $item): mixed => $item['value'],
            $items
        );
    }
    foreach ($replacements as $name => $value) {
        $data['collections'][$name] = is_array($value) ? $value : [];
    }
    return $data;
}

function gateway_shared_state_protected_recycle_bin_ids(
    array $currentData,
    ?array $patch,
    ?array $replacementData
): array {
    $currentRows = is_array($currentData['collections']['recycleBin'] ?? null)
        ? $currentData['collections']['recycleBin']
        : [];
    $currentById = [];
    foreach ($currentRows as $row) {
        $id = is_array($row) ? trim((string) ($row['id'] ?? '')) : '';
        if ($id !== '') {
            $currentById[$id] = $row;
        }
    }
    if ($currentById === []) {
        return [];
    }
    if ($replacementData !== null) {
        $nextRows = is_array($replacementData['collections']['recycleBin'] ?? null)
            ? $replacementData['collections']['recycleBin']
            : [];
    } else {
        $change = is_array($patch['collections']['recycleBin'] ?? null)
        ? $patch['collections']['recycleBin']
        : null;
        if ($change === null) {
            return [];
        }
        if (is_array($change['replace'] ?? null)) {
            $nextRows = $change['replace'];
        } else {
            $nextById = $currentById;
            foreach (is_array($change['deletes'] ?? null) ? $change['deletes'] : [] as $id) {
                unset($nextById[trim((string) $id)]);
            }
            foreach (is_array($change['upserts'] ?? null) ? $change['upserts'] : [] as $row) {
                $id = is_array($row) ? trim((string) ($row['id'] ?? '')) : '';
                if ($id !== '') {
                    $nextById[$id] = $row;
                }
            }
            $nextRows = array_values($nextById);
        }
    }
    $nextById = [];
    foreach ($nextRows as $row) {
        $id = is_array($row) ? trim((string) ($row['id'] ?? '')) : '';
        if ($id !== '') {
            $nextById[$id] = $row;
        }
    }
    $protected = [];
    foreach ($currentById as $id => $row) {
        if (!isset($nextById[$id]) || json_encode($nextById[$id]) !== json_encode($row)) {
            $protected[] = $id;
        }
    }
    return $protected;
}

function gateway_shared_state_version(int $revision): string
{
    return 'mysql-' . max(0, $revision);
}

function gateway_shared_state_iso_date(string $value): string
{
    $date = new DateTimeImmutable($value, new DateTimeZone('UTC'));
    return $date->format('Y-m-d\TH:i:s.v\Z');
}

function gateway_shared_state_public_meta(?array $meta): array
{
    $revision = max(0, (int) ($meta['revision'] ?? 0));
    return [
        'exists' => $meta !== null,
        'revision' => $revision,
        'backendId' => gateway_shared_state_snapshot_backend_id(),
        'versionTag' => $meta !== null ? gateway_shared_state_version($revision) : '',
        'updatedAt' => $meta !== null ? gateway_shared_state_iso_date((string) $meta['updated_at']) : '',
        'updatedBy' => (string) ($meta['updated_by'] ?? ''),
        'source' => 'mysql',
        'offline' => false,
        'writable' => true,
        'pendingCount' => 0,
    ];
}

function gateway_shared_state_snapshot_backend_id(): string
{
    static $backendId = null;
    if (is_string($backendId)) {
        return $backendId;
    }
    $settings = gateway_server_settings();
    $environmentConnection = trim((string) (getenv('AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING') ?: ''));
    $dedicatedConnection = trim((string) ($settings['sharedRecordLocksMySqlConnectionString'] ?? ''));
    $useApplicationsConnection = ($settings['sharedRecordLocksMySqlUseApplicationsConnection'] ?? true) !== false;
    if ($environmentConnection !== '' || $dedicatedConnection !== '' || $useApplicationsConnection) {
        $connection = gateway_parse_connection_string(
            $environmentConnection !== ''
                ? $environmentConnection
                : ($dedicatedConnection !== ''
                    ? $dedicatedConnection
                    : (string) ($settings['studentApplicationsMySqlConnectionString'] ?? ''))
        );
    } else {
        $connection = [
            'host' => (string) ($settings['sharedRecordLocksMySqlHost'] ?? ''),
            'port' => (string) ($settings['sharedRecordLocksMySqlPort'] ?? '3306'),
            'database' => (string) ($settings['sharedRecordLocksMySqlDatabase'] ?? ''),
            'user' => (string) ($settings['sharedRecordLocksMySqlUser'] ?? ''),
        ];
    }
    $identity = [
        'host' => strtolower(trim((string) ($connection['server'] ?? $connection['host'] ?? ''))),
        'port' => max(1, (int) ($connection['port'] ?? 3306)),
        'database' => trim((string) ($connection['database'] ?? '')),
        'user' => trim((string) ($connection['uid'] ?? $connection['user'] ?? '')),
    ];
    $encoded = json_encode($identity, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    $backendId = hash('sha256', is_string($encoded) ? $encoded : serialize($identity));
    return $backendId;
}

function gateway_shared_state_snapshot_base_path(): string
{
    $suffix = substr(
        hash('sha256', gateway_shared_state_snapshot_backend_id() . '|' . gateway_shared_state_key()),
        0,
        24
    );
    return ais_auth_storage_root() . '/shared-state-snapshot-' . $suffix;
}

function gateway_shared_state_snapshot_meta_path(): string
{
    return gateway_shared_state_snapshot_base_path() . '.meta.json';
}

function gateway_shared_state_snapshot_data_path(): string
{
    return gateway_shared_state_snapshot_base_path() . '.data.json';
}

function gateway_shared_state_snapshot_with_lock(callable $operation): mixed
{
    $lockPath = gateway_shared_state_snapshot_base_path() . '.lock';
    $lock = fopen($lockPath, 'c+');
    if ($lock === false) {
        throw new RuntimeException('Не удалось открыть блокировку снимка общей базы.');
    }
    @chmod($lockPath, 0600);
    try {
        if (!flock($lock, LOCK_EX)) {
            throw new RuntimeException('Не удалось заблокировать снимок общей базы.');
        }
        return $operation();
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function gateway_shared_state_snapshot_write_json(string $path, array $payload): void
{
    $json = json_encode(
        $payload,
        JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE
    );
    if ($json === false) {
        throw new RuntimeException('Не удалось подготовить снимок общей базы.');
    }
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    if (file_put_contents($temporary, $json, LOCK_EX) === false) {
        @unlink($temporary);
        throw new RuntimeException('Не удалось сохранить снимок общей базы.');
    }
    @chmod($temporary, 0600);
    if (!rename($temporary, $path)) {
        @unlink($temporary);
        throw new RuntimeException('Не удалось обновить снимок общей базы.');
    }
}

function gateway_shared_state_snapshot_read_meta(): ?array
{
    $path = gateway_shared_state_snapshot_meta_path();
    if (!is_file($path)) {
        return null;
    }
    $payload = json_decode((string) file_get_contents($path), true);
    if (
        !is_array($payload)
        || (int) ($payload['schemaVersion'] ?? 0) !== 1
        || (string) ($payload['stateKey'] ?? '') !== gateway_shared_state_key()
        || (string) ($payload['backendId'] ?? '') !== gateway_shared_state_snapshot_backend_id()
        || !is_array($payload['meta'] ?? null)
    ) {
        return null;
    }
    return $payload['meta'];
}

function gateway_shared_state_snapshot_read_data(int $revision): ?array
{
    if ($revision <= 0) {
        return null;
    }
    $path = gateway_shared_state_snapshot_data_path();
    if (!is_file($path)) {
        return null;
    }
    $payload = json_decode((string) file_get_contents($path), true);
    if (
        !is_array($payload)
        || (int) ($payload['schemaVersion'] ?? 0) !== 1
        || (string) ($payload['stateKey'] ?? '') !== gateway_shared_state_key()
        || (string) ($payload['backendId'] ?? '') !== gateway_shared_state_snapshot_backend_id()
        || (int) ($payload['revision'] ?? 0) !== $revision
        || !is_array($payload['data'] ?? null)
    ) {
        return null;
    }
    return $payload['data'];
}

function gateway_shared_state_snapshot_store(array $meta, array $data, bool $lockHeld = false): void
{
    $revision = max(0, (int) ($meta['revision'] ?? 0));
    if ($revision <= 0) {
        return;
    }
    if (!$lockHeld) {
        try {
            gateway_shared_state_snapshot_with_lock(
                static function () use ($meta, $data): mixed {
                    gateway_shared_state_snapshot_store($meta, $data, true);
                    return null;
                }
            );
        } catch (Throwable) {
            // The snapshot is only an optimization. Preserve the last complete
            // snapshot if the lock or a temporary file cannot be created.
        }
        return;
    }
    $currentMeta = gateway_shared_state_snapshot_read_meta();
    $currentRevision = max(0, (int) ($currentMeta['revision'] ?? 0));
    if ($currentRevision > $revision) {
        return;
    }
    try {
        gateway_shared_state_snapshot_write_json(gateway_shared_state_snapshot_data_path(), [
            'schemaVersion' => 1,
            'stateKey' => gateway_shared_state_key(),
            'backendId' => gateway_shared_state_snapshot_backend_id(),
            'revision' => $revision,
            'data' => $data,
        ]);
        gateway_shared_state_snapshot_write_json(gateway_shared_state_snapshot_meta_path(), [
            'schemaVersion' => 1,
            'stateKey' => gateway_shared_state_key(),
            'backendId' => gateway_shared_state_snapshot_backend_id(),
            'meta' => $meta,
        ]);
    } catch (Throwable) {
        $latestMeta = gateway_shared_state_snapshot_read_meta();
        $latestRevision = max(0, (int) ($latestMeta['revision'] ?? 0));
        if ($latestRevision <= $revision) {
            @unlink(gateway_shared_state_snapshot_data_path());
            try {
                gateway_shared_state_snapshot_write_json(gateway_shared_state_snapshot_meta_path(), [
                    'schemaVersion' => 1,
                    'stateKey' => gateway_shared_state_key(),
                    'backendId' => gateway_shared_state_snapshot_backend_id(),
                    'meta' => ['revision' => $revision],
                ]);
            } catch (Throwable) {
                @unlink(gateway_shared_state_snapshot_meta_path());
            }
        }
    }
}

function gateway_shared_state_snapshot_invalidate(
    ?int $revision = null,
    bool $lockHeld = false,
    ?array $meta = null
): void
{
    if (!$lockHeld) {
        try {
            gateway_shared_state_snapshot_with_lock(
                static function () use ($revision, $meta): mixed {
                    gateway_shared_state_snapshot_invalidate($revision, true, $meta);
                    return null;
                }
            );
        } catch (Throwable) {
            // A later revision may already own the snapshot. Do not remove it
            // without the lock merely because cache invalidation failed.
        }
        return;
    }
    if ($revision !== null) {
        $revision = max(0, $revision);
        $currentMeta = gateway_shared_state_snapshot_read_meta();
        $currentRevision = max(0, (int) ($currentMeta['revision'] ?? 0));
        if ($currentRevision >= $revision) {
            return;
        }
        @unlink(gateway_shared_state_snapshot_data_path());
        $markerMeta = $meta !== null && (int) ($meta['revision'] ?? 0) === $revision
            ? $meta
            : ['revision' => $revision];
        try {
            gateway_shared_state_snapshot_write_json(gateway_shared_state_snapshot_meta_path(), [
                'schemaVersion' => 1,
                'stateKey' => gateway_shared_state_key(),
                'backendId' => gateway_shared_state_snapshot_backend_id(),
                'meta' => $markerMeta,
            ]);
        } catch (Throwable) {
            @unlink(gateway_shared_state_snapshot_meta_path());
        }
        return;
    }
    @unlink(gateway_shared_state_snapshot_meta_path());
    @unlink(gateway_shared_state_snapshot_data_path());
}

function gateway_shared_state_snapshot_cached(int $expectedRevision = 0): ?array
{
    $meta = gateway_shared_state_snapshot_read_meta();
    $revision = max(0, (int) ($meta['revision'] ?? 0));
    if ($meta === null || $revision <= 0 || ($expectedRevision > 0 && $revision !== $expectedRevision)) {
        return null;
    }
    $data = gateway_shared_state_snapshot_read_data($revision);
    return $data === null ? null : ['meta' => $meta, 'data' => $data];
}

function gateway_shared_state_snapshot_refresh(PDO $pdo, bool $includeData = true): array
{
    return gateway_shared_state_snapshot_with_lock(static function () use ($pdo, $includeData): array {
        for ($attempt = 0; $attempt < 4; $attempt += 1) {
            $metaBefore = gateway_shared_state_meta($pdo);
            if ($metaBefore === null) {
                gateway_shared_state_snapshot_invalidate(null, true);
                return ['meta' => null, 'data' => null];
            }
            $revisionBefore = max(0, (int) ($metaBefore['revision'] ?? 0));
            $cachedMeta = gateway_shared_state_snapshot_read_meta();
            if (max(0, (int) ($cachedMeta['revision'] ?? 0)) === $revisionBefore) {
                if (!$includeData) {
                    return ['meta' => $metaBefore, 'data' => null];
                }
                $cachedData = gateway_shared_state_snapshot_read_data($revisionBefore);
                if ($cachedData !== null) {
                    return ['meta' => $metaBefore, 'data' => $cachedData];
                }
            }
            $data = gateway_shared_state_read_data($pdo);
            $metaAfter = gateway_shared_state_meta($pdo);
            $revisionAfter = max(0, (int) ($metaAfter['revision'] ?? 0));
            if ($metaAfter === null || $revisionAfter !== $revisionBefore) {
                continue;
            }
            gateway_shared_state_snapshot_store($metaAfter, $data, true);
            return ['meta' => $metaAfter, 'data' => $data];
        }
        throw new RuntimeException(
            'Общая база изменялась во время подготовки снимка. Повторите запрос.'
        );
    });
}

function gateway_shared_state_upsert_entry(
    PDOStatement $statement,
    string $type,
    string $group,
    string $key,
    int $order,
    mixed $value
): void {
    $json = json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    $statement->execute([gateway_shared_state_key(), $type, $group, $key, $order, $json]);
}

function gateway_shared_state_replace_data(PDO $pdo, array $data): void
{
    if (!is_array($data['collections'] ?? null) || !is_array($data['dictionaries'] ?? null)) {
        throw new InvalidArgumentException('Общая база передана в некорректном формате.');
    }
    $delete = $pdo->prepare('DELETE FROM ais_shared_state_entries WHERE state_key = ?');
    $delete->execute([gateway_shared_state_key()]);
    $insert = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_entries
  (state_key, entry_type, group_name, item_key, sort_order, data_json, updated_at)
VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
ON DUPLICATE KEY UPDATE
  sort_order = VALUES(sort_order), data_json = VALUES(data_json), updated_at = VALUES(updated_at)
SQL);
    foreach ($data['collections'] as $name => $rows) {
        if (!preg_match('/^[A-Za-z0-9_-]{1,120}$/', (string) $name)) {
            continue;
        }
        $rows = is_array($rows) ? array_values($rows) : [];
        gateway_shared_state_upsert_entry($insert, 'collection_meta', (string) $name, '__collection__', 0, null);
        $rowsHaveIds = true;
        foreach ($rows as $row) {
            if (!is_array($row) || trim((string) ($row['id'] ?? '')) === '') {
                $rowsHaveIds = false;
                break;
            }
        }
        if (!$rowsHaveIds) {
            gateway_shared_state_upsert_entry($insert, 'collection_replace', (string) $name, '__replace__', 0, $rows);
            continue;
        }
        foreach ($rows as $index => $row) {
            gateway_shared_state_upsert_entry(
                $insert,
                'collection',
                (string) $name,
                (string) $row['id'],
                (int) $index,
                $row
            );
        }
    }
    foreach (['dictionaries' => 'dictionary', 'meta' => 'meta'] as $group => $type) {
        foreach (is_array($data[$group] ?? null) ? $data[$group] : [] as $name => $value) {
            gateway_shared_state_upsert_entry($insert, $type, '', (string) $name, 0, $value);
        }
    }
    foreach ($data as $name => $value) {
        if (in_array($name, ['collections', 'dictionaries', 'meta'], true)) {
            continue;
        }
        gateway_shared_state_upsert_entry($insert, 'root', '', (string) $name, 0, $value);
    }
}

function gateway_shared_state_apply_patch(PDO $pdo, array $patch): void
{
    $insert = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_entries
  (state_key, entry_type, group_name, item_key, sort_order, data_json, updated_at)
VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
ON DUPLICATE KEY UPDATE data_json = VALUES(data_json), updated_at = VALUES(updated_at)
SQL);
    $insertWithOrder = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_entries
  (state_key, entry_type, group_name, item_key, sort_order, data_json, updated_at)
VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
ON DUPLICATE KEY UPDATE
  sort_order = VALUES(sort_order), data_json = VALUES(data_json), updated_at = VALUES(updated_at)
SQL);
    $deleteCollection = $pdo->prepare(<<<'SQL'
DELETE FROM ais_shared_state_entries
WHERE state_key = ? AND group_name = ?
  AND entry_type IN ('collection', 'collection_meta', 'collection_replace')
SQL);
    $deleteReplacement = $pdo->prepare(<<<'SQL'
DELETE FROM ais_shared_state_entries
WHERE state_key = ? AND group_name = ? AND entry_type = 'collection_replace'
SQL);
    $deleteRecord = $pdo->prepare(<<<'SQL'
DELETE FROM ais_shared_state_entries
WHERE state_key = ? AND entry_type = 'collection' AND group_name = ? AND item_key = ?
SQL);
    $updateOrder = $pdo->prepare(<<<'SQL'
UPDATE ais_shared_state_entries
SET sort_order = ?, updated_at = UTC_TIMESTAMP(3)
WHERE state_key = ? AND entry_type = 'collection' AND group_name = ? AND item_key = ?
SQL);
    foreach (is_array($patch['collections'] ?? null) ? $patch['collections'] : [] as $name => $change) {
        $name = (string) $name;
        if (!preg_match('/^[A-Za-z0-9_-]{1,120}$/', $name) || !is_array($change)) {
            continue;
        }
        if (is_array($change['replace'] ?? null)) {
            $deleteCollection->execute([gateway_shared_state_key(), $name]);
            gateway_shared_state_upsert_entry($insertWithOrder, 'collection_meta', $name, '__collection__', 0, null);
            $rows = array_values($change['replace']);
            $rowsHaveIds = true;
            foreach ($rows as $row) {
                if (!is_array($row) || trim((string) ($row['id'] ?? '')) === '') {
                    $rowsHaveIds = false;
                    break;
                }
            }
            if (!$rowsHaveIds) {
                gateway_shared_state_upsert_entry($insertWithOrder, 'collection_replace', $name, '__replace__', 0, $rows);
            } else {
                foreach ($rows as $index => $row) {
                    gateway_shared_state_upsert_entry($insertWithOrder, 'collection', $name, (string) $row['id'], (int) $index, $row);
                }
            }
            continue;
        }
        gateway_shared_state_upsert_entry($insert, 'collection_meta', $name, '__collection__', 0, null);
        $deleteReplacement->execute([gateway_shared_state_key(), $name]);
        foreach (is_array($change['deletes'] ?? null) ? $change['deletes'] : [] as $id) {
            $deleteRecord->execute([gateway_shared_state_key(), $name, (string) $id]);
        }
        $order = is_array($change['order'] ?? null) ? array_values($change['order']) : [];
        $orderById = array_flip(array_map('strval', $order));
        foreach (is_array($change['upserts'] ?? null) ? $change['upserts'] : [] as $index => $row) {
            if (!is_array($row) || trim((string) ($row['id'] ?? '')) === '') {
                continue;
            }
            $id = (string) $row['id'];
            gateway_shared_state_upsert_entry(
                $order !== [] ? $insertWithOrder : $insert,
                'collection',
                $name,
                $id,
                isset($orderById[$id]) ? (int) $orderById[$id] : 1000000000 + (int) $index,
                $row
            );
        }
        foreach ($order as $index => $id) {
            $updateOrder->execute([(int) $index, gateway_shared_state_key(), $name, (string) $id]);
        }
    }
    foreach (['dictionaries' => 'dictionary', 'meta' => 'meta', 'root' => 'root'] as $group => $type) {
        foreach (is_array($patch[$group] ?? null) ? $patch[$group] : [] as $name => $value) {
            gateway_shared_state_upsert_entry($insert, $type, '', (string) $name, 0, $value);
        }
    }
}

function gateway_shared_state_lock_conflict(PDO $pdo, array $patch, string $clientId): ?array
{
    $select = $pdo->prepare(<<<'SQL'
SELECT entity_type, entity_id, client_id, owner_login, owner_name, acquired_at, expires_at
FROM ais_record_locks
WHERE entity_type = ? AND entity_id = ? AND expires_at > UTC_TIMESTAMP(3) AND client_id <> ?
LIMIT 1
SQL);
    foreach (is_array($patch['collections'] ?? null) ? $patch['collections'] : [] as $collection => $change) {
        if (!is_array($change)) {
            continue;
        }
        $ids = [];
        foreach (is_array($change['upserts'] ?? null) ? $change['upserts'] : [] as $row) {
            if (is_array($row) && trim((string) ($row['id'] ?? '')) !== '') {
                $ids[] = (string) $row['id'];
            }
        }
        foreach (is_array($change['deletes'] ?? null) ? $change['deletes'] : [] as $id) {
            $ids[] = (string) $id;
        }
        foreach (array_unique($ids) as $id) {
            $select->execute([(string) $collection, $id, $clientId]);
            $row = $select->fetch();
            if (is_array($row)) {
                return $row;
            }
        }
    }
    return null;
}

function gateway_normalize_shared_state_contract_data(array $data): array
{
    if (is_array($data['collections']['contracts'] ?? null)) {
        $data['collections']['contracts'] = gateway_normalize_employee_contract_expiration_rows(
            $data['collections']['contracts']
        );
    }
    return $data;
}

function gateway_normalize_shared_state_contract_patch(array $patch): array
{
    $change = is_array($patch['collections']['contracts'] ?? null)
        ? $patch['collections']['contracts']
        : null;
    if ($change === null) {
        return $patch;
    }
    if (is_array($change['replace'] ?? null)) {
        $patch['collections']['contracts']['replace'] =
            gateway_normalize_employee_contract_expiration_rows($change['replace']);
    }
    if (is_array($change['upserts'] ?? null)) {
        $patch['collections']['contracts']['upserts'] =
            gateway_normalize_employee_contract_expiration_rows($change['upserts']);
    }
    return $patch;
}

function gateway_shared_state_contract_expiration_checked_date(PDO $pdo): string
{
    $statement = $pdo->prepare(<<<'SQL'
SELECT data_json
FROM ais_shared_state_entries
WHERE state_key = ? AND entry_type = 'meta' AND group_name = ''
  AND item_key = 'automaticContractExpirationCheckedDate'
LIMIT 1
SQL);
    $statement->execute([gateway_shared_state_key()]);
    $row = $statement->fetch();
    if (!is_array($row)) {
        return '';
    }
    try {
        return gateway_contract_calendar_date_key(
            gateway_shared_state_decode_value($row['data_json'] ?? '""')
        );
    } catch (Throwable) {
        return '';
    }
}

function gateway_shared_state_ensure_contract_expiration(PDO $pdo): bool
{
    if ($pdo->inTransaction()) {
        return false;
    }
    $todayKey = gateway_moscow_calendar_date_key();
    $metaBefore = gateway_shared_state_meta($pdo);
    if (
        $metaBefore === null
        || gateway_shared_state_contract_expiration_checked_date($pdo) === $todayKey
    ) {
        return false;
    }
    $changedContracts = [];
    $savedMeta = null;
    $nextRevision = 0;
    $pdo->beginTransaction();
    try {
        $meta = gateway_shared_state_meta($pdo, true);
        if ($meta === null) {
            $pdo->commit();
            return false;
        }
        if (gateway_shared_state_contract_expiration_checked_date($pdo) === $todayKey) {
            $pdo->commit();
            return false;
        }
        $data = gateway_shared_state_read_data($pdo);
        $contracts = is_array($data['collections']['contracts'] ?? null)
            ? array_values($data['collections']['contracts'])
            : [];
        $normalizedContracts = gateway_normalize_employee_contract_expiration_rows(
            $contracts,
            $todayKey
        );
        foreach ($contracts as $index => $contract) {
            $normalized = $normalizedContracts[$index] ?? $contract;
            if (
                is_array($contract)
                && is_array($normalized)
                && json_encode($contract) !== json_encode($normalized)
            ) {
                $changedContracts[] = $normalized;
            }
        }
        $patch = [
            'collections' => [],
            'meta' => ['automaticContractExpirationCheckedDate' => $todayKey],
        ];
        if ($changedContracts !== []) {
            $patch['collections']['contracts'] = ['replace' => $normalizedContracts];
        }
        gateway_shared_state_apply_patch($pdo, $patch);
        $nextRevision = max(0, (int) ($meta['revision'] ?? 0)) + 1;
        $upsertMeta = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_meta (state_key, revision, updated_at, updated_by)
VALUES (?, ?, UTC_TIMESTAMP(3), ?)
ON DUPLICATE KEY UPDATE
  revision = VALUES(revision), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)
SQL);
        $upsertMeta->execute([
            gateway_shared_state_key(),
            $nextRevision,
            'automatic-contract-expiration',
        ]);
        $savedMeta = gateway_shared_state_meta($pdo);
        $pdo->commit();
    } catch (Throwable $error) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $error;
    }
    gateway_shared_state_snapshot_invalidate($nextRevision, false, $savedMeta);
    foreach ($changedContracts as $contract) {
        ais_audit_try_append([
            'action' => 'Договор автоматически перенесён в истекшие',
            'area' => 'Сотрудники',
            'entityType' => 'contracts',
            'entityId' => (string) ($contract['id'] ?? ''),
            'entityLabel' => (string) ($contract['name'] ?? ''),
            'details' => 'Наступил следующий день после даты «Срок по».',
            'source' => 'automatic-contract-expiration',
        ]);
    }
    return true;
}

function gateway_decode_shared_state_json(string $body, int &$unicodeReplacements): ?array
{
    $unicodeReplacements = 0;
    $payload = json_decode($body, true);
    if (json_last_error() !== JSON_ERROR_UTF16) return is_array($payload) ? $payload : null;

    // JSON.stringify can encode an isolated JS UTF-16 code unit as "\ud83d".
    // PHP rejects it. Repair only such escapes in string VALUES, never field
    // names (normalizing keys could silently merge two different properties).
    // Possessive runs avoid backtracking over large HTML/email text fields.
    $normalized = preg_replace_callback(
        '~"(?:[^"\\\\]++|\\\\.)*+"[ \t\r\n]*:?~s',
        static function (array $token) use (&$unicodeReplacements): string {
            if (str_ends_with($token[0], ':')) return $token[0];
            return preg_replace_callback(
                '~\\\\(?:u[dD][89aAbB][0-9a-fA-F]{2}\\\\u[dD][c-fC-F][0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)~s',
                static function (array $match) use (&$unicodeReplacements): string {
                    $escape = $match[0];
                    // Paired surrogates (12 bytes), escaped backslashes and all
                    // other escapes are copied byte-for-byte, not reinterpreted.
                    if (strlen($escape) !== 6 || substr($escape, 0, 2) !== '\u') return $escape;
                    $code = hexdec(substr($escape, 2));
                    if ($code < 0xd800 || $code > 0xdfff) return $escape;
                    $unicodeReplacements++;
                    return '\ufffd';
                },
                $token[0]
            ) ?? $token[0];
        },
        $body
    );
    if ($normalized === null || $unicodeReplacements === 0) return null;
    $payload = json_decode($normalized, true);
    if (!is_array($payload)) $unicodeReplacements = 0;
    return is_array($payload) ? $payload : null;
}

function gateway_shared_state_json_error(int $jsonError, int $receivedBytes, int $declaredBytes): string
{
    $reason = match ($jsonError) {
        JSON_ERROR_DEPTH => 'превышена глубина вложенности',
        JSON_ERROR_STATE_MISMATCH => 'нарушена структура JSON',
        JSON_ERROR_CTRL_CHAR => 'недопустимый управляющий символ',
        JSON_ERROR_SYNTAX => 'нарушен синтаксис JSON',
        JSON_ERROR_UTF8 => 'повреждена кодировка UTF-8',
        JSON_ERROR_UTF16 => 'непарный символ Unicode (возможно, обрезанный эмодзи)',
        default => 'ожидался объект JSON',
    };
    if ($receivedBytes === 0) $reason = 'сервер получил пустое тело запроса';
    elseif ($declaredBytes > $receivedBytes) $reason = 'тело запроса получено не полностью';
    $size = (string) $receivedBytes;
    if ($declaredBytes > 0) $size .= ' из ' . $declaredBytes;
    return 'Некорректный JSON общей базы: ' . $reason . '. Получено ' . $size . ' байт; код JSON ' . $jsonError . '.';
}

function gateway_handle_shared_state(string $method, string $body, array $currentUser): void
{
    $pdo = gateway_record_locks_pdo();
    if ($method === 'GET') {
        $expirationRevisionChanged = gateway_shared_state_ensure_contract_expiration($pdo);
        $metadataOnly = ($_GET['metadata'] ?? '') === '1';
        $expectedRevision = max(0, (int) ($_GET['revision'] ?? 0));
        $usePreparedSnapshot = !$expirationRevisionChanged
            && !$metadataOnly
            && ($_GET['snapshot'] ?? '') === '1'
            && $expectedRevision > 0;
        $snapshot = $usePreparedSnapshot
            ? gateway_shared_state_snapshot_cached($expectedRevision)
            : null;
        if ($snapshot === null) {
            $snapshot = gateway_shared_state_snapshot_refresh($pdo, !$metadataOnly);
        }
        $response = gateway_shared_state_public_meta($snapshot['meta']);
        if (!$metadataOnly) {
            $response['warning'] = '';
            $response['data'] = $snapshot['data'];
        }
        gateway_json(200, $response);
    }
    if ($method !== 'POST') {
        gateway_fail(405, 'Method not allowed');
    }
    if (strlen($body) > 40 * 1024 * 1024) {
        gateway_fail(413, 'Пакет синхронизации превышает допустимый размер.');
    }
    $unicodeReplacements = 0;
    $payload = gateway_decode_shared_state_json($body, $unicodeReplacements);
    if (!is_array($payload)) {
        gateway_fail(400, gateway_shared_state_json_error(
            json_last_error(), strlen($body), max(0, (int) ($_SERVER['CONTENT_LENGTH'] ?? 0))
        ));
    }
    $patch = is_array($payload['patch'] ?? null) ? $payload['patch'] : null;
    $data = is_array($payload['data'] ?? null) ? $payload['data'] : null;
    if ($patch === null && $data === null) {
        gateway_fail(400, 'Не переданы изменения общей базы.');
    }
    if ($patch !== null) {
        $patch = gateway_normalize_shared_state_contract_patch($patch);
    }
    if ($data !== null) {
        $data = gateway_normalize_shared_state_contract_data($data);
    }
    $requestedRevision = max(0, (int) ($payload['baseRevision'] ?? 0));
    $clientId = substr(trim((string) ($payload['clientId'] ?? '')), 0, 160);
    if ($patch !== null) {
        $locked = gateway_shared_state_lock_conflict($pdo, $patch, $clientId);
        if ($locked !== null) {
            gateway_json(423, [
                'error' => 'Одна из изменяемых записей сейчас заблокирована другим пользователем.',
                'locked' => true,
                'lock' => gateway_public_record_lock($locked, $clientId),
            ]);
        }
    }
    $pdo->beginTransaction();
    try {
        $meta = gateway_shared_state_meta($pdo, true);
        $currentRevision = max(0, (int) ($meta['revision'] ?? 0));
        if ($patch === null && $requestedRevision !== $currentRevision) {
            $pdo->rollBack();
            gateway_json(409, [
                'error' => 'Общая база уже изменена другим пользователем.',
                'conflict' => true,
                ...gateway_shared_state_public_meta($meta),
            ]);
        }
        if ($meta === null && $data === null) {
            throw new RuntimeException('Общая база ещё не создана.');
        }
        // Re-evaluate dates after acquiring the revision lock. A request can wait here
        // across Moscow midnight or behind the daily expiration transaction.
        if ($patch !== null) {
            $patch = gateway_normalize_shared_state_contract_patch($patch);
        }
        if ($data !== null) {
            $data = gateway_normalize_shared_state_contract_data($data);
        }
        $recycleBinChange = is_array($patch['collections']['recycleBin'] ?? null)
            ? $patch['collections']['recycleBin']
            : null;
        $canChangeRecycleBin = $data !== null || (
            $recycleBinChange !== null
            && (
                is_array($recycleBinChange['replace'] ?? null)
                || (is_array($recycleBinChange['deletes'] ?? null)
                    && $recycleBinChange['deletes'] !== [])
                || (is_array($recycleBinChange['upserts'] ?? null)
                    && $recycleBinChange['upserts'] !== [])
            )
        );
        if ($meta !== null && $canChangeRecycleBin) {
            $protectedRecycleBinIds = gateway_shared_state_protected_recycle_bin_ids(
                gateway_shared_state_read_data($pdo),
                $patch,
                $data
            );
            if ($protectedRecycleBinIds !== []) {
                $pdo->rollBack();
                gateway_fail(
                    403,
                    'Удалять или изменять элементы корзины через общую синхронизацию запрещено. '
                    . 'Используйте восстановление или административное безвозвратное удаление.'
                );
            }
        }
        if ($data !== null) {
            gateway_shared_state_replace_data($pdo, $data);
        } else {
            gateway_shared_state_apply_patch($pdo, $patch);
        }
        $nextRevision = $currentRevision + 1;
        $updatedBy = substr((string) ($currentUser['login'] ?? $currentUser['name'] ?? 'system'), 0, 160);
        $upsertMeta = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_meta (state_key, revision, updated_at, updated_by)
VALUES (?, ?, UTC_TIMESTAMP(3), ?)
ON DUPLICATE KEY UPDATE
  revision = VALUES(revision), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)
SQL);
        $upsertMeta->execute([gateway_shared_state_key(), $nextRevision, $updatedBy]);
        $savedMeta = gateway_shared_state_meta($pdo);
        $merged = $patch !== null && $requestedRevision !== $currentRevision;
        $savedData = null;
        if ($data !== null || $merged || $unicodeReplacements > 0) {
            $savedData = gateway_shared_state_read_data($pdo);
        }
        $pdo->commit();
        if ($savedData !== null && $savedMeta !== null) {
            gateway_shared_state_snapshot_store($savedMeta, $savedData);
        } else {
            gateway_shared_state_snapshot_invalidate($nextRevision, false, $savedMeta);
        }
        $response = [
            'ok' => true,
            'conflict' => false,
            'locked' => false,
            'merged' => $merged,
            ...gateway_shared_state_public_meta($savedMeta),
        ];
        if ($response['merged'] || $unicodeReplacements > 0) {
            $response['data'] = $savedData;
        } else {
            $response['data'] = null;
        }
        gateway_json(200, $response);
    } catch (Throwable $error) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $error;
    }
}

function gateway_trash_error(string $message, int $status = 400): RuntimeException
{
    return new RuntimeException($message, $status);
}

function gateway_trash_request(array $payload, bool $permanentDelete): array
{
    $id = trim(str_replace("\0", '', (string) ($payload['id'] ?? '')));
    if ($id === '' || mb_strlen($id, 'UTF-8') > 191 || preg_match('/[\r\n]/u', $id)) {
        throw gateway_trash_error('Не указан элемент корзины.');
    }
    $baseRevision = filter_var(
        $payload['baseRevision'] ?? null,
        FILTER_VALIDATE_INT,
        ['options' => ['min_range' => 0]]
    );
    if ($baseRevision === false) {
        throw gateway_trash_error('Не указана ревизия общей базы.');
    }
    if ($permanentDelete) {
        $confirmationPhrase = (string) (
            $payload['confirmationPhrase'] ?? $payload['phrase'] ?? ''
        );
        if (($payload['confirmed'] ?? null) !== true || $confirmationPhrase !== 'Удалить') {
            throw gateway_trash_error(
                'Безвозвратное удаление не подтверждено фразой «Удалить».'
            );
        }
    }
    return ['id' => $id, 'baseRevision' => (int) $baseRevision];
}

function gateway_trash_find_item(array $data, string $id): array
{
    $rows = is_array($data['collections']['recycleBin'] ?? null)
        ? array_values($data['collections']['recycleBin'])
        : [];
    $indexes = [];
    foreach ($rows as $index => $item) {
        if (is_array($item) && trim((string) ($item['id'] ?? '')) === $id) {
            $indexes[] = (int) $index;
        }
    }
    if ($indexes === []) {
        throw gateway_trash_error('Элемент корзины не найден.', 404);
    }
    if (count($indexes) !== 1) {
        throw gateway_trash_error(
            'В корзине найдены дубли элемента. Операция остановлена.',
            409
        );
    }
    $index = $indexes[0];
    return ['rows' => $rows, 'index' => $index, 'item' => $rows[$index]];
}

function gateway_trash_restore_mutation(array $data, string $id): array
{
    $found = gateway_trash_find_item($data, $id);
    $item = $found['item'];
    $collection = trim((string) ($item['collection'] ?? ''));
    if (!preg_match('/^[A-Za-z0-9_-]{1,120}$/', $collection) || $collection === 'recycleBin') {
        throw gateway_trash_error(
            'Элемент корзины повреждён: не указан раздел восстановления.',
            409
        );
    }
    $record = $item['record'] ?? null;
    if (!is_array($record)) {
        throw gateway_trash_error(
            'Элемент корзины повреждён: нет снимка записи.',
            409
        );
    }
    $recordId = trim((string) ($record['id'] ?? ''));
    if ($recordId === '' || mb_strlen($recordId, 'UTF-8') > 191) {
        throw gateway_trash_error(
            'Элемент корзины повреждён: нет идентификатора записи.',
            409
        );
    }
    if (trim((string) ($item['recordId'] ?? $recordId)) !== $recordId) {
        throw gateway_trash_error(
            'Элемент корзины повреждён: идентификаторы записи не совпадают.',
            409
        );
    }
    $targetRows = is_array($data['collections'][$collection] ?? null)
        ? array_values($data['collections'][$collection])
        : [];
    foreach ($targetRows as $activeRecord) {
        if (is_array($activeRecord) && trim((string) ($activeRecord['id'] ?? '')) === $recordId) {
            throw gateway_trash_error(
                'В активном разделе уже есть запись с таким идентификатором.',
                409
            );
        }
    }
    $related = $item['related']['globalDirectExpenses'] ?? [];
    if (!is_array($related)) {
        throw gateway_trash_error(
            'Элемент корзины повреждён: некорректны связанные затраты.',
            409
        );
    }
    $expenseIds = [];
    foreach ($related as $expense) {
        $expenseId = is_array($expense) ? trim((string) ($expense['id'] ?? '')) : '';
        if ($expenseId === '') {
            throw gateway_trash_error(
                'Элемент корзины повреждён: связанные затраты не имеют идентификатора.',
                409
            );
        }
        if (isset($expenseIds[$expenseId]) || ($collection === 'directExpenses' && $expenseId === $recordId)) {
            throw gateway_trash_error(
                'В снимке корзины найдены дубли связанных затрат.',
                409
            );
        }
        $expenseIds[$expenseId] = true;
    }
    $activeExpenses = is_array($data['collections']['directExpenses'] ?? null)
        ? array_values($data['collections']['directExpenses'])
        : [];
    $activeExpensesById = [];
    foreach ($activeExpenses as $expense) {
        $expenseId = is_array($expense) ? trim((string) ($expense['id'] ?? '')) : '';
        if ($expenseId !== '') {
            $activeExpensesById[$expenseId] = $expense;
        }
    }
    $expensesToRestore = [];
    foreach ($related as $expense) {
        $expenseId = trim((string) ($expense['id'] ?? ''));
        if (!isset($activeExpensesById[$expenseId])) {
            $expensesToRestore[] = $expense;
            continue;
        }
        if (json_encode($activeExpensesById[$expenseId]) !== json_encode($expense)) {
            throw gateway_trash_error(
                'Одна из связанных затрат уже есть в активной базе с другими данными.',
                409
            );
        }
    }

    $originalIndex = filter_var(
        $item['originalIndex'] ?? count($targetRows),
        FILTER_VALIDATE_INT,
        ['options' => ['min_range' => 0]]
    );
    if ($originalIndex === false) {
        $originalIndex = count($targetRows);
    }
    $originalIndex = min((int) $originalIndex, count($targetRows));
    array_splice($targetRows, $originalIndex, 0, [$record]);
    $data['collections'][$collection] = $targetRows;
    if ($expensesToRestore !== []) {
        $restoredExpenses = $collection === 'directExpenses'
            ? $data['collections']['directExpenses']
            : $activeExpenses;
        array_push($restoredExpenses, ...$expensesToRestore);
        $data['collections']['directExpenses'] = $restoredExpenses;
    }
    array_splice($found['rows'], (int) $found['index'], 1);
    $data['collections']['recycleBin'] = $found['rows'];
    return [$data, [
        'id' => $id,
        'collection' => $collection,
        'recordId' => $recordId,
        'label' => mb_substr((string) (
            $item['label'] ?? $record['fullName'] ?? $record['name'] ?? $recordId
        ), 0, 500, 'UTF-8'),
        'restoredExpenses' => count($expensesToRestore),
    ]];
}

function gateway_trash_permanent_delete_mutation(array $data, string $id): array
{
    $found = gateway_trash_find_item($data, $id);
    $item = $found['item'];
    array_splice($found['rows'], (int) $found['index'], 1);
    $data['collections']['recycleBin'] = $found['rows'];
    return [$data, [
        'id' => $id,
        'collection' => trim((string) ($item['collection'] ?? '')),
        'recordId' => trim((string) ($item['record']['id'] ?? $item['recordId'] ?? '')),
        'label' => mb_substr((string) (
            $item['label'] ?? $item['record']['fullName'] ?? $item['record']['name'] ?? $id
        ), 0, 500, 'UTF-8'),
    ]];
}

function gateway_handle_trash_route(
    string $method,
    string $path,
    string $body,
    array $currentUser
): void {
    if ($method !== 'POST') {
        gateway_fail(405, 'Method not allowed');
    }
    $permanentDelete = $path === '/api/admin/trash/permanent-delete';
    if ($permanentDelete) {
        gateway_require_admin($currentUser);
    }
    $request = gateway_trash_request(gateway_read_json_body($body), $permanentDelete);
    try {
        $pdo = gateway_record_locks_pdo();
    } catch (Throwable $error) {
        gateway_fail(503, 'Общая MySQL-база недоступна: ' . $error->getMessage());
    }
    try {
        $pdo->beginTransaction();
        $meta = gateway_shared_state_meta($pdo, true);
        $currentRevision = max(0, (int) ($meta['revision'] ?? 0));
        if ($request['baseRevision'] !== $currentRevision) {
            throw gateway_trash_error(
                'Общая база уже изменена другим пользователем.',
                409
            );
        }
        if ($meta === null) {
            throw gateway_trash_error('Общая база ещё не создана.', 409);
        }
        $data = gateway_shared_state_read_data($pdo);
        [$nextData, $summary] = $permanentDelete
            ? gateway_trash_permanent_delete_mutation($data, $request['id'])
            : gateway_trash_restore_mutation($data, $request['id']);
        gateway_shared_state_replace_data(
            $pdo,
            gateway_normalize_shared_state_contract_data($nextData)
        );
        $nextRevision = $currentRevision + 1;
        $updatedBy = substr(
            (string) ($currentUser['login'] ?? $currentUser['name'] ?? 'system'),
            0,
            160
        );
        $upsertMeta = $pdo->prepare(<<<'SQL'
INSERT INTO ais_shared_state_meta (state_key, revision, updated_at, updated_by)
VALUES (?, ?, UTC_TIMESTAMP(3), ?)
ON DUPLICATE KEY UPDATE
  revision = VALUES(revision), updated_at = VALUES(updated_at), updated_by = VALUES(updated_by)
SQL);
        $upsertMeta->execute([gateway_shared_state_key(), $nextRevision, $updatedBy]);
        $savedMeta = gateway_shared_state_meta($pdo);
        $savedData = gateway_shared_state_read_data($pdo);
        $pdo->commit();
        ais_audit_try_append([
            'action' => $permanentDelete
                ? 'Безвозвратно удалён элемент корзины'
                : 'Восстановлена запись из корзины',
            'area' => 'Корзина',
            'entityType' => $permanentDelete ? 'recycleBin' : $summary['collection'],
            'entityId' => $permanentDelete ? $summary['id'] : $summary['recordId'],
            'entityLabel' => $summary['label'],
            'details' => $permanentDelete
                ? trim(
                    'Элемент корзины: ' . $summary['id'] . '; раздел: ' . $summary['collection']
                    . '.'
                )
                : 'Элемент корзины: ' . $summary['id']
                    . '; восстановлено связанных затрат: '
                    . $summary['restoredExpenses'],
            'source' => 'recycle-bin',
        ], $currentUser);
        if ($savedMeta !== null) {
            gateway_shared_state_snapshot_store($savedMeta, $savedData);
        } else {
            gateway_shared_state_snapshot_invalidate($nextRevision);
        }
        gateway_json(200, [
            'ok' => true,
            ($permanentDelete ? 'deleted' : 'restored') => $summary,
            ...gateway_shared_state_public_meta($savedMeta),
        ]);
    } catch (Throwable $error) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        $status = $error instanceof PDOException ? 503 : (int) $error->getCode();
        gateway_fail($status >= 400 && $status <= 599 ? $status : 500, $error->getMessage());
    }
}

function gateway_record_lock_identifier(mixed $value, string $label): string
{
    $text = trim((string) $value);
    if ($text === '' || strlen($text) > 160 || !preg_match('/^[A-Za-z0-9_.:@-]+$/', $text)) {
        throw new InvalidArgumentException($label . ' блокировки указан некорректно.');
    }
    return $text;
}

function gateway_public_record_lock(?array $row, string $clientId): ?array
{
    if ($row === null) {
        return null;
    }
    $utc = new DateTimeZone('UTC');
    $acquiredAt = new DateTimeImmutable((string) $row['acquired_at'], $utc);
    $expiresAt = new DateTimeImmutable((string) $row['expires_at'], $utc);
    return [
        'entityType' => (string) $row['entity_type'],
        'entityId' => (string) $row['entity_id'],
        'ownerLogin' => (string) $row['owner_login'],
        'ownerName' => (string) $row['owner_name'],
        'acquiredAt' => $acquiredAt->format('Y-m-d\TH:i:s.v\Z'),
        'expiresAt' => $expiresAt->format('Y-m-d\TH:i:s.v\Z'),
        'ownedByClient' => $clientId !== '' && hash_equals((string) $row['client_id'], $clientId),
    ];
}

function gateway_handle_record_locks(string $method, string $body, array $currentUser): void
{
    $pdo = gateway_record_locks_pdo();
    if ($method === 'GET') {
        $clientId = trim((string) ($_GET['clientId'] ?? ''));
        $statement = $pdo->query(<<<'SQL'
SELECT entity_type, entity_id, client_id, owner_login, owner_name, acquired_at, expires_at
FROM ais_record_locks
WHERE expires_at > UTC_TIMESTAMP(3)
ORDER BY updated_at DESC
LIMIT 5000
SQL);
        $locks = [];
        while ($row = $statement->fetch()) {
            $locks[] = gateway_public_record_lock($row, $clientId);
        }
        gateway_json(200, [
            'locks' => $locks,
            'revision' => (int) floor(microtime(true) * 1000),
            'ttlMs' => 30000,
            'pollIntervalMs' => 1000,
            'source' => 'mysql',
        ]);
    }
    if ($method !== 'POST') {
        gateway_fail(405, 'Method not allowed');
    }
    $payload = json_decode($body, true);
    if (!is_array($payload)) {
        gateway_fail(400, 'Некорректный JSON запроса блокировки.');
    }
    $action = strtolower(trim((string) ($payload['action'] ?? 'acquire')));
    if (!in_array($action, ['acquire', 'renew', 'release'], true)) {
        gateway_fail(400, 'Неизвестное действие с блокировкой записи.');
    }
    $entityType = gateway_record_lock_identifier($payload['entityType'] ?? '', 'Раздел');
    $entityId = gateway_record_lock_identifier($payload['entityId'] ?? '', 'Идентификатор записи');
    $clientId = gateway_record_lock_identifier($payload['clientId'] ?? '', 'Идентификатор клиента');
    $pdo->beginTransaction();
    try {
        $select = $pdo->prepare(<<<'SQL'
SELECT entity_type, entity_id, client_id, owner_login, owner_name, acquired_at, expires_at
FROM ais_record_locks
WHERE entity_type = ? AND entity_id = ?
FOR UPDATE
SQL);
        $select->execute([$entityType, $entityId]);
        $existing = $select->fetch() ?: null;
        $now = new DateTimeImmutable('now', new DateTimeZone('UTC'));
        $existingActive = $existing !== null
            && new DateTimeImmutable((string) $existing['expires_at'], new DateTimeZone('UTC')) > $now;
        if ($existingActive && !hash_equals((string) $existing['client_id'], $clientId)) {
            $pdo->commit();
            gateway_json(423, [
                'error' => 'Запись уже редактируется другим пользователем.',
                'locked' => true,
                'lock' => gateway_public_record_lock($existing, $clientId),
            ]);
        }
        if ($action === 'release') {
            $delete = $pdo->prepare(
                'DELETE FROM ais_record_locks WHERE entity_type = ? AND entity_id = ? AND client_id = ?'
            );
            $delete->execute([$entityType, $entityId, $clientId]);
            $pdo->commit();
            gateway_json(200, [
                'ok' => true,
                'locked' => false,
                'released' => true,
                'lock' => null,
                'revision' => (int) floor(microtime(true) * 1000),
                'ttlMs' => 30000,
                'source' => 'mysql',
            ]);
        }
        $acquiredAt = $existingActive && hash_equals((string) $existing['client_id'], $clientId)
            ? new DateTimeImmutable((string) $existing['acquired_at'], new DateTimeZone('UTC'))
            : $now;
        $expiresAt = $now->modify('+30 seconds');
        $row = [
            'entity_type' => $entityType,
            'entity_id' => $entityId,
            'client_id' => $clientId,
            'owner_login' => mb_substr((string) ($currentUser['login'] ?? ''), 0, 160, 'UTF-8'),
            'owner_name' => mb_substr((string) ($currentUser['name'] ?? $currentUser['login'] ?? 'Пользователь'), 0, 240, 'UTF-8'),
            'acquired_at' => $acquiredAt->format('Y-m-d H:i:s.v'),
            'expires_at' => $expiresAt->format('Y-m-d H:i:s.v'),
            'updated_at' => $now->format('Y-m-d H:i:s.v'),
        ];
        $upsert = $pdo->prepare(<<<'SQL'
INSERT INTO ais_record_locks (
  entity_type, entity_id, client_id, owner_login, owner_name, acquired_at, expires_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON DUPLICATE KEY UPDATE
  client_id = VALUES(client_id),
  owner_login = VALUES(owner_login),
  owner_name = VALUES(owner_name),
  acquired_at = VALUES(acquired_at),
  expires_at = VALUES(expires_at),
  updated_at = VALUES(updated_at)
SQL);
        $upsert->execute(array_values($row));
        $pdo->commit();
        gateway_json(200, [
            'ok' => true,
            'locked' => false,
            'released' => false,
            'lock' => gateway_public_record_lock($row, $clientId),
            'revision' => (int) floor(microtime(true) * 1000),
            'ttlMs' => 30000,
            'source' => 'mysql',
        ]);
    } catch (Throwable $error) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $error;
    }
}

if (defined('AIS_GATEWAY_LIBRARY_ONLY') && AIS_GATEWAY_LIBRARY_ONLY === true) {
    return;
}

// The runtime module lives outside public_html. Do not initialize the
// inbox on unrelated requests or expose the CLI tick over HTTP.
function gateway_pdf_runtime(): void
{
    require_once dirname(__DIR__, 2) . '/lms-runtime/app/background-pdf.php';
}

// Machine endpoint, separate from the browser session. Resolve the current
// site account and permissions here. A client cannot supply an inbox owner.
function gateway_shared_pdf_user(array $meta): array
{
    $key = $meta['principalKey'] ?? '';
    if (!is_string($key) || !preg_match('/^[a-f0-9]{64}$/D', $key)
        || ($meta['stateKey'] ?? '') !== gateway_shared_state_key()) {
        throw new RuntimeException('Неверный профиль.',403);
    }
    $matches = [];
    foreach (ais_auth_load_users() as $candidate) {
        if (($candidate['status'] ?? '') !== 'active' || ($candidate['role'] ?? '') === 'student') continue;
        if (gateway_shared_auth_role_identity($candidate)['key'] !== $key) continue;
        if ((string)($candidate['employeeId'] ?? '') !== ($meta['employeeId'] ?? '')) continue;
        $matches[] = $candidate;
    }
    if (count($matches) !== 1) throw new RuntimeException('Профиль не найден.',403);
    $user = gateway_resolve_shared_auth_user(ais_auth_public_user($matches[0]));
    if (!in_array($user['role'],['admin','manager'],true) || $user['role'] !== ($meta['role'] ?? '')) {
        throw new RuntimeException('Раздел недоступен.',403);
    }
    if (($user['authSource'] ?? '') === 'employee') {
        $contracts = gateway_shared_state_read_collection(gateway_record_locks_pdo(),'contracts');
        $directory = gateway_build_employee_auth_directory($contracts);
        $employees = array_column($directory['employees'],null,'id');
        if (($employees[$user['employeeId']]['access']['status'] ?? '') !== 'active') {
            throw new RuntimeException('Доступ отключён.',403);
        }
    }
    return $user;
}

function gateway_shared_pdf_http(string $path, string $method, string $body): void
{
    if ($path !== '/api/auth/shared-pdf') return;
    $settings = gateway_tunnel_settings();
    $headers = gateway_request_headers();
    if (!$settings || $method !== 'POST' || !hash_equals($settings['secret'], (string)($headers['x-ais-gateway-token'] ?? ''))) {
        gateway_fail(404,'Not found');
    }
    if (gateway_database_demo_mode_enabled()) gateway_database_demo_mode_fail();
    session_write_close();
    try {
        $meta = json_decode((string)base64_decode($headers['x-ais-pdf-meta'] ?? '',true),true,8,JSON_THROW_ON_ERROR);
        $user = gateway_shared_pdf_user($meta);
        gateway_pdf_runtime();
        $inbox = gateway_pdf_inbox();
        $inbox->bindLocalAccount($user,$meta['principalKey'],(string)($meta['account'] ?? ''));
        header('Cache-Control: no-store, private');
        $action = $meta['action'] ?? '';
        if ($action === 'list') gateway_json(200,['items'=>$inbox->items($user)]);
        if ($action === 'publish') gateway_json(200,['item'=>$inbox->publishLocal($user,$meta['item'],$body)]);
        $id = (string)($meta['id'] ?? '');
        if (!preg_match('/^[a-f0-9]{64}$/D',$id)) gateway_fail(400,'Некорректный номер.');
        if ($action === 'download') gateway_send_node_response($inbox->download($user,$id));
        if ($action === 'cancel') {
            $inbox->cancelWaiting($user,$id);
            gateway_json(200,['ok'=>true]);
        }
        gateway_fail(400,'Некорректный запрос.');
    } catch (Throwable $e) {
        gateway_fail(in_array($e->getCode(),[400,403,404,409,429],true) ? $e->getCode() : 503,'Общая очередь PDF недоступна.');
    }
}

function gateway_archive_final_pdf(string $path, array $response, array $user): void
{
    if ($path !== '/api/contracts/student-document-preview/finalize' || ($response['status'] ?? 0) !== 200
        || !str_starts_with((string)($response['body'] ?? ''),'%PDF-')) return;
    try {
        gateway_pdf_runtime();
        $name = rawurldecode(gateway_response_header($response,'X-Generated-Document-File-Name'));
        gateway_pdf_inbox()->publishLocal($user, ['id'=>bin2hex(random_bytes(32)), 'state'=>'ready',
            'name'=>$name ?: 'Документ.pdf', 'createdAt'=>time(), 'expiresAt'=>time()+259200], $response['body']);
    } catch (Throwable $error) {
        // A completed save must never be repeated just because archiving failed.
        error_log('AIS: failed to archive finalized PDF');
    }
}

function gateway_pdf_http(string $path, string $method, array $user, array $headers, string $body): void
{
    $jobs = '/api/contracts/pdf-jobs';
    $document = '/api/contracts/student-document';
    $session = $headers['x-ais-session-id'];
    $generation = (string) ($headers['x-document-generation-id'] ?? '');
    $background = ($headers['x-ais-pdf-background'] ?? '') === '1' && $method === 'POST';
    $cancel = $method === 'POST' && $path === $document . '-preview/abort-generation';
    if (!$cancel && !str_starts_with($path, $jobs) && !($background && in_array($path, [$document, $document . '-queue'], true))) return;
    if (gateway_database_demo_mode_enabled()) gateway_database_demo_mode_fail();
    try {
        gateway_pdf_runtime();
        if ($cancel) {
            $id = (string) (json_decode($body, true)['generationId'] ?? '');
            if (preg_match('/^[a-zA-Z0-9_-]{16,100}$/D', $id) && gateway_pdf_inbox()->cancel($user, $id, $session)) {
                gateway_json(200, ['ok' => true]);
            }
            return;
        }
        if ($path === $document) {
            $input = json_decode($body, true);
            if (!is_array($input)) gateway_fail(400, 'Не удалось прочитать параметры документа.');
            if (empty($input['previewOnly']) && strtolower(trim((string) ($input['outputFormat'] ?? ''))) === 'docx') return;
            unset($input);
            session_write_close();
            $item = gateway_pdf_inbox()->submit($user, $session, $generation, $body);
            gateway_send_node_response(AisPdfInbox::waiting($item));
        }
        if ($path === $document . '-queue') {
            $response = gateway_run_document_operation(true, fn() => gateway_pdf_inbox()->resume($user, $session, $generation));
            gateway_track_document_preview_affinity('POST', $document, '{}', $response, 'server');
            gateway_send_node_response($response);
        }
        session_write_close();
        header('Cache-Control: no-store, private');
        if ($method === 'GET' && $path === $jobs) gateway_json(200, ['items' => gateway_pdf_inbox()->items($user)]);
        if (preg_match('#^/api/contracts/pdf-jobs/([a-f0-9]{64})$#D', $path, $match)) {
            if ($method === 'GET') gateway_send_node_response(gateway_pdf_inbox()->download($user, $match[1]));
            if ($method === 'DELETE' && ($headers['x-requested-with'] ?? '') === 'AIS-Web') {
                gateway_pdf_inbox()->cancelWaiting($user, $match[1]);
                gateway_json(200, ['ok' => true]);
            }
        }
        gateway_fail(404, 'Документ не найден.');
    } catch (Throwable $error) {
        $code = $error->getCode();
        if (in_array($code, [400, 403, 404, 409, 429], true)) gateway_fail($code, $error->getMessage());
        gateway_fail(503, 'Сервис фонового формирования временно занят. Проверьте раздел «Мои PDF».');
    }
}

if (PHP_SAPI === 'cli' && ($argv[1] ?? '') === '--pdf-worker') {
    umask(0077);
    try {
        gateway_pdf_runtime();
        $inbox = gateway_pdf_inbox();
        // Keep the worker compatible with a rolling deployment of the private module.
        if (method_exists($inbox, 'drain')) $inbox->drain();
        else $inbox->tick();
        $heartbeat = dirname(__DIR__, 2) . '/lms-runtime/data/pdf-inbox/last-tick';
        if (file_put_contents($heartbeat, (string)time(), LOCK_EX) === false) exit(1);
        exit(0);
    } catch (Throwable $error) {
        // Never print requests, connection settings or filenames to cron mail.
        exit(1);
    }
}

set_time_limit(AIS_GATEWAY_TIMEOUT_SECONDS + 20);
$method = strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET'));
if (!in_array($method, ['GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS'], true)) {
    gateway_fail(405, 'Method not allowed');
}

$requestPath = gateway_request_path();
$isPreviewControlRequest = in_array($requestPath, [
    '/api/contracts/student-document-queue',
    '/api/contracts/student-document-preview/abort-generation',
    '/api/contracts/student-document-preview/finalize',
    '/api/contracts/student-document-preview/editor-start',
    '/api/contracts/student-document-preview/editor-save',
    '/api/contracts/student-document-preview/editor-discard',
    '/api/contracts/student-document-preview/editor-refresh',
    '/api/contracts/student-document-preview/cancel',
], true);
$requestBodyLimit = $requestPath === '/api/contracts/partner-registry-sync' ? 16384
    : ($isPreviewControlRequest ? 4096 : AIS_GATEWAY_MAX_REQUEST_BYTES);
$contentLength = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($contentLength > $requestBodyLimit) {
    gateway_fail(413, 'Размер запроса превышает допустимый предел.');
}
$inputStream = fopen('php://input', 'rb');
if ($inputStream === false) {
    gateway_fail(400, 'Не удалось прочитать тело запроса.');
}
$body = (string) stream_get_contents($inputStream, $requestBodyLimit + 1);
fclose($inputStream);
if (strlen($body) > $requestBodyLimit) {
    gateway_fail(413, 'Размер запроса превышает допустимый предел.');
}

try {
    if ($requestPath === '/api/contracts/partner-registry-sync' && $method === 'POST') {
        try {
            gateway_partner_registry_sync($body);
        } catch (Throwable $error) {
            gateway_fail(503, 'Не удалось проверить сохранённые заявки.');
        }
    }
    if ($requestPath === '/api/student-enrollment/paid-order' && $method === 'POST') {
        gateway_send_node_response(gateway_run_node($requestPath, $method, gateway_request_headers(), $body));
    }
    $sessionUser = ais_auth_current_user();
    if (($sessionUser['role'] ?? '') === 'student'
        && !in_array($requestPath, ['/api/auth/login', '/api/auth/logout', '/api/auth/me', '/api/health'], true)
        && !str_starts_with($requestPath, '/api/student-portal')) {
        gateway_fail(403, 'Раздел недоступен в кабинете слушателя.');
    }
    if (str_starts_with($requestPath, '/data/')) {
        if (
            gateway_database_demo_mode_enabled()
            && $requestPath !== '/data/max-messenger-icon.png'
        ) {
            gateway_database_demo_mode_fail();
        }
        gateway_serve_protected_data($requestPath);
    }
    gateway_shared_pdf_http($requestPath, $method, $body);
    gateway_handle_shared_auth_role_proxy($method, $requestPath, $body);
    if (str_starts_with($requestPath, '/api/auth/')) {
        if (in_array($requestPath, [
            '/api/auth/partner-registration/challenge',
            '/api/auth/partner-registration',
            '/api/auth/partner-registration/confirm',
        ], true)) {
            if (gateway_database_demo_mode_enabled()) {
                gateway_database_demo_mode_fail();
            }
            $publicHeaders = gateway_request_headers();
            $publicHeaders['x-ais-public-app-url'] = gateway_public_app_url();
            $publicHeaders['x-ais-client-ip'] = substr((string) ($_SERVER['REMOTE_ADDR'] ?? ''), 0, 80);
            $response = gateway_run_node(gateway_api_url(), $method, $publicHeaders, $body);
            gateway_send_node_response($response);
        }
        gateway_handle_auth_route($method, $requestPath, $body);
        gateway_fail(405, 'Method not allowed');
    }
    if ($requestPath === '/api/health') {
        $response = gateway_run_node('/api/health', $method, gateway_request_headers(), $body);
        gateway_send_node_response($response);
    }
    if (str_starts_with($requestPath, '/api/document-conversion/source/')) {
        if (gateway_database_demo_mode_enabled()) {
            gateway_database_demo_mode_fail();
        }
        $response = gateway_run_node(gateway_api_url(), $method, gateway_request_headers(), $body);
        gateway_send_node_response($response);
    }

    if (
        gateway_database_demo_mode_enabled()
        && str_starts_with($requestPath, '/api/advertising/')
    ) {
        gateway_database_demo_mode_fail();
    }
    gateway_handle_advertising_source_proxy($method, $requestPath, $body);

    $currentUser = gateway_require_user();
    $authenticatedHeaders = gateway_request_headers();
    $authenticatedHeaders['x-ais-user-id'] = (string) ($currentUser['id'] ?? '');
    $authenticatedHeaders['x-ais-user-login'] = (string) ($currentUser['login'] ?? '');
    $authenticatedHeaders['x-ais-user-name'] = (string) ($currentUser['name'] ?? '');
    $authenticatedHeaders['x-ais-user-role'] = (string) ($currentUser['role'] ?? 'manager');
    $authenticatedHeaders['x-ais-employee-id'] = (string) ($currentUser['employeeId'] ?? '');
    $authenticatedHeaders['x-ais-student-id'] = (string) ($currentUser['studentId'] ?? '');
    $authenticatedHeaders['x-ais-student-version'] = (string) ($currentUser['studentCredentialVersion'] ?? '');
    $authenticatedHeaders['x-ais-session-id'] = hash('sha256', (string) session_id());
    $authenticatedHeaders['x-ais-session-expires-at'] = (string) ais_auth_session_expires_at_ms();
    unset($authenticatedHeaders['x-ais-document-backend']);
    unset($authenticatedHeaders['x-ais-demo-mode-reauthenticated']);
    unset($authenticatedHeaders['x-ais-demo-mode-id-secret']);
    if (($currentUser['role'] ?? '') === 'student' || str_starts_with($requestPath, '/api/student-portal')
        || $requestPath === '/api/students/enrollment-review'
        || $requestPath === '/api/students/education-documents'
        || $requestPath === '/api/students/portal-preview' || str_starts_with($requestPath, '/api/students/portal-preview/')) {
        session_write_close();
        gateway_send_node_response(gateway_run_node(gateway_api_url(), $method, $authenticatedHeaders, $body));
    }
    if ($requestPath === '/api/admin/demo-mode') {
        gateway_require_admin($currentUser);
        if ($method === 'POST' && gateway_database_demo_mode_enabled()) {
            $demoModePayload = gateway_read_json_body($body);
            if (($demoModePayload['enabled'] ?? null) === false) {
                gateway_verify_admin_password(
                    $currentUser,
                    (string) ($demoModePayload['currentPassword'] ?? '')
                );
                $authenticatedHeaders['x-ais-demo-mode-reauthenticated'] = '1';
            }
        }
        $response = gateway_run_node(gateway_api_url(), $method, $authenticatedHeaders, $body);
        gateway_send_node_response($response);
    }
    if (gateway_database_demo_mode_enabled()) {
        if (
            $method === 'GET'
            && $requestPath === '/api/shared-state'
            && (string) ($_GET['flush'] ?? '') !== '1'
        ) {
            $response = gateway_run_node(gateway_api_url(), $method, $authenticatedHeaders, $body);
            gateway_send_node_response($response);
        }
        if (
            in_array($method, ['GET', 'HEAD'], true)
            && $requestPath === '/api/student-photo'
        ) {
            $demoPhotoTunnelSettings = gateway_tunnel_settings();
            if ($demoPhotoTunnelSettings !== null) {
                try {
                    $demoPhotoHeaders = $authenticatedHeaders;
                    $demoPhotoHeaders['x-ais-demo-mode-id-secret'] = ais_database_demo_mode_id_secret();
                    $response = gateway_run_tunnel(
                        $demoPhotoTunnelSettings,
                        gateway_api_url(),
                        $method,
                        $demoPhotoHeaders,
                        $body
                    );
                    $response['headers']['X-AIS-Processing'] = 'local-tunnel';
                    gateway_send_node_response($response);
                } catch (Throwable $tunnelError) {
                    gateway_fail(
                        503,
                        'Фотография недоступна: проверьте, что компьютер Server включён и туннель запущен.'
                    );
                }
            }
            $response = gateway_run_node(gateway_api_url(), $method, $authenticatedHeaders, $body);
            gateway_send_node_response($response);
        }
        gateway_database_demo_mode_fail();
    }
    if ((string) ($currentUser['role'] ?? '') === 'partner'
        && !str_starts_with($requestPath, '/api/partner/')) {
        gateway_fail(403, 'Раздел недоступен в кабинете партнёра.');
    }
    if (in_array($requestPath, [
        '/api/trash/restore',
        '/api/admin/trash/permanent-delete',
    ], true)) {
        gateway_handle_trash_route($method, $requestPath, $body, $currentUser);
    }
    gateway_handle_audit_routes($method, $requestPath, $body, $currentUser);
    gateway_handle_admin_users($method, $requestPath, $body, $currentUser);
    gateway_handle_admin_external_services($method, $requestPath, $currentUser);
    if (
        ($method === 'POST' && $requestPath === '/api/settings/system-documents')
        || in_array($requestPath, [
            '/api/statistics/sources',
            '/api/statistics/sources/test',
            '/api/advertising/email-collector/settings',
            '/api/advertising/sites',
            '/api/advertising/catalog',
        ], true)
        || in_array($requestPath, [
            '/api/yandex-disk/test',
            '/api/student-applications-email/test',
            '/api/mysql-locks/test',
        ], true)
        || $requestPath === '/api/students/export-database'
        || str_starts_with($requestPath, '/api/students/export-database/')
    ) {
        gateway_require_admin($currentUser);
    }

    gateway_cleanup_jobs();
    $url = gateway_api_url();
    $path = (string) parse_url($url, PHP_URL_PATH);

    if ($path === '/api/shared-state') {
        gateway_handle_shared_state($method, $body, $currentUser);
    }

    if ($path === '/api/shared-state/locks') {
        gateway_handle_record_locks($method, $body, $currentUser);
    }

    gateway_pdf_http($path, $method, $currentUser, $authenticatedHeaders, $body);
    $queueData = dirname(__DIR__, 2) . '/lms-runtime/data';
    if ($path === '/api/contracts/student-document-queue') {
        if ($method !== 'POST') gateway_fail(405, 'Method not allowed');
        $key = gateway_queue_id($authenticatedHeaders, (string) ($authenticatedHeaders['x-document-generation-id'] ?? ''));
        if (!$key) gateway_fail(400, 'Не указан номер формирования документа.');
        session_write_close();
        $slot = null;
        gateway_send_node_response(gateway_document_admit($queueData, $key, null, $slot));
    }
    $documentTunnelRoute = gateway_document_tunnel_handles($method, $path);
    $documentEditorControlRoute = gateway_document_editor_control_requires_tunnel($method, $path);
    $previewRequestToken = gateway_document_preview_request_token(
        $method,
        $path,
        $body,
        (string) ($_GET['previewToken'] ?? '')
    );
    $previewAffinityBackend = gateway_document_preview_affinity_backend($previewRequestToken);
    $tunnelSettings = gateway_tunnel_settings();
    if ($method === 'POST' && $path === '/api/contracts/student-document-preview/abort-generation') {
        $key = gateway_queue_id($authenticatedHeaders, (string) (json_decode($body, true)['generationId'] ?? ''));
        if ($key !== '' && gateway_queue_forget($queueData, $key)) gateway_json(200, ['ok' => true]);
        // Cancel on both potential backends, including a generation that failed over before returning a preview token.
        $response = gateway_run_document_operation(true, fn() => gateway_run_node($url, $method, $authenticatedHeaders, $body));
        if ($tunnelSettings !== null) {
            $tunnelResponse = gateway_run_document_operation(true, fn() => gateway_run_tunnel($tunnelSettings, $url, $method, $authenticatedHeaders, $body));
            if ((int) $tunnelResponse['status'] < 200 || (int) $tunnelResponse['status'] >= 300) {
                gateway_send_node_response($tunnelResponse);
            }
        }
        gateway_send_node_response($response);
    }

    if ($path === '/api/interface-layout') {
        gateway_handle_interface_layout($method, $body);
    }
    if ($previewAffinityBackend === 'tunnel' && $tunnelSettings === null) {
        gateway_fail(
            503,
            'Предварительный просмотр создан локальным сервисом, который сейчас недоступен. '
            . 'Запустите локальные сервисы и повторите действие.'
        );
    }
    if (
        $previewAffinityBackend !== 'server'
        && $tunnelSettings !== null
        && gateway_tunnel_handles($method, $path)
        && !gateway_document_compute_uses_queue($method, $path, $previewAffinityBackend)
    ) {
        try {
            $tunnelHeaders = $authenticatedHeaders;
            if ($documentTunnelRoute) {
                $tunnelHeaders['x-ais-document-backend'] = 'tunnel';
            }
            $response = gateway_run_document_operation($documentTunnelRoute, fn() => gateway_run_tunnel(
                $tunnelSettings,
                $url,
                $method,
                $tunnelHeaders,
                $body
            ));
            gateway_track_document_preview_affinity(
                $method,
                $path,
                $body,
                $response,
                'tunnel'
            );
            $response['headers']['X-AIS-Processing'] = 'local-tunnel';
            gateway_archive_final_pdf($path,$response,$currentUser);
            gateway_send_node_response($response);
        } catch (GatewayTunnelUnavailableException $tunnelError) {
            if (!$documentTunnelRoute || $previewRequestToken !== '') {
                gateway_fail(
                    503,
                    $previewRequestToken !== ''
                        ? 'Предварительный просмотр нельзя безопасно перенести на другой сервис. '
                            . 'Запустите локальные сервисы и повторите действие.'
                        : 'Локальный сервис системы недоступен. '
                            . 'Проверьте, что компьютер включён и туннель запущен.'
                );
            }
        } catch (Throwable $tunnelError) {
            gateway_fail(
                503,
                'Локальный сервис системы недоступен. '
                . 'Проверьте, что компьютер включён и туннель запущен.'
            );
        }
    }

    if ($documentEditorControlRoute) {
        gateway_fail(
            503,
            'Сессия онлайн-редактора привязана к локальному сервису, который сейчас недоступен. '
            . 'Запустите локальные сервисы и обновите сессию редактирования.'
        );
    }

    if ($method === 'POST' && $path === '/api/students/recognize-documents/start') {
        $ocrPayload = json_decode($body, true);
        if (!is_array($ocrPayload)) {
            gateway_fail(400, 'Некорректный запрос распознавания документов.');
        }
        $ocrPayload['source'] = 'webdav';
        $ocrBody = json_encode($ocrPayload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if ($ocrBody === false) {
            gateway_fail(400, 'Не удалось подготовить запрос распознавания документов.');
        }
        $nodeResponse = gateway_run_node(
            '/api/students/recognize-documents/direct',
            'POST',
            gateway_request_headers(),
            $ocrBody
        );
        $job = gateway_store_completed_job('ocr', $nodeResponse, (string) $currentUser['id']);
        gateway_json(202, gateway_public_ocr_job($job));
    }

    if ($method === 'GET' && preg_match(
        '#^/api/students/recognize-documents/(status|result)$#',
        $path,
        $matches
    )) {
        $id = (string) ($_GET['jobId'] ?? '');
        [$job, $paths] = gateway_read_job($id);
        if ((string) ($job['ownerId'] ?? '') !== (string) $currentUser['id']
            && (string) ($currentUser['role'] ?? '') !== 'admin') {
            gateway_fail(404, 'Задание распознавания не найдено.');
        }
        if (($job['kind'] ?? '') !== 'ocr') {
            gateway_fail(404, 'Задание распознавания не найдено.');
        }
        if ($matches[1] === 'status') {
            gateway_json(200, gateway_public_ocr_job($job));
        }
        if (($job['status'] ?? '') === 'failed') {
            gateway_fail(400, (string) ($job['error'] ?? 'Распознавание документов не выполнено.'));
        }
        gateway_send_node_response([
            'status' => (int) ($job['resultStatus'] ?? 200),
            'headers' => is_array($job['resultHeaders'] ?? null) ? $job['resultHeaders'] : [],
            'body' => (string) @file_get_contents($paths['body']),
        ]);
    }

    if ($method === 'POST' && $path === '/api/students/import-applications/query') {
        gateway_handle_application_query(gateway_request_headers(), $body);
    }

    if ($method === 'POST' && in_array($path, [
        '/api/students/import-database/start',
        '/api/students/export-database/start',
    ], true)) {
        $kind = str_contains($path, '/import-') ? 'import' : 'export';
        $directUrl = $kind === 'import'
            ? '/api/students/import-database'
            : '/api/students/export-database';
        $nodeResponse = gateway_run_node($directUrl, $method, gateway_request_headers(), $body);
        $job = gateway_store_completed_job($kind, $nodeResponse, (string) $currentUser['id']);
        gateway_json(202, gateway_public_job($job));
    }

    if ($method === 'GET' && preg_match(
        '#^/api/students/(import|export)-database/(status|result)$#',
        $path,
        $matches
    )) {
        $id = (string) ($_GET['id'] ?? '');
        [$job, $paths] = gateway_read_job($id);
        if ((string) ($job['ownerId'] ?? '') !== (string) $currentUser['id']
            && (string) ($currentUser['role'] ?? '') !== 'admin') {
            gateway_fail(404, 'Серверная задача не найдена.');
        }
        if ($job['kind'] !== $matches[1]) {
            gateway_fail(404, 'Серверная задача не найдена.');
        }
        if ($matches[2] === 'status') {
            gateway_json(200, gateway_public_job($job));
        }
        if ($job['status'] === 'failed') {
            gateway_fail(400, (string) ($job['error'] ?? 'Серверная операция завершилась с ошибкой.'));
        }
        gateway_send_node_response([
            'status' => (int) ($job['resultStatus'] ?? 200),
            'headers' => is_array($job['resultHeaders'] ?? null) ? $job['resultHeaders'] : [],
            'body' => (string) @file_get_contents($paths['body']),
        ]);
    }

    $serverHeaders = $authenticatedHeaders;
    if ($documentTunnelRoute) {
        $serverHeaders['x-ais-document-backend'] = 'server';
    }
    $response = gateway_run_document_operation($documentTunnelRoute, fn() => gateway_run_node($url, $method, $serverHeaders, $body));
    gateway_archive_final_pdf($path,$response,$currentUser);
    gateway_track_document_preview_affinity(
        $method,
        $path,
        $body,
        $response,
        'server'
    );
    gateway_send_node_response($response);
} catch (Throwable $error) {
    gateway_fail($error->getCode() === 409 ? 409 : 500, $error->getMessage());
}
