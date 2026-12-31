<?php
declare(strict_types=1);

// Private runtime module. The only entry points are the authenticated gateway
// and its CLI worker. Never store cookies, gateway credentials or browser headers.
final class AisPdfInbox
{
    private const WAIT_SECONDS = 86400;
    private const KEEP_SECONDS = 3 * 86400;
    private const MAX_BYTES = 512 * 1024 * 1024;
    private const MAX_PENDING = 64;
    private const MAX_PERSONAL_PENDING = 16;
    private string $dir;
    private string $key;

    public function __construct(private string $data, string $secret)
    {
        if (!function_exists('openssl_encrypt') || strlen($secret) < 32) {
            throw new RuntimeException('Недоступно защищённое хранилище PDF.');
        }
        $this->key = hash_hkdf('sha256', $secret, 32, 'ais-lms:private-pdf-inbox:v1');
        $this->dir = $data . '/pdf-inbox';
        if (!is_dir($this->dir) && !@mkdir($this->dir, 0700) && !is_dir($this->dir)) {
            throw new RuntimeException('Не удалось создать хранилище PDF.');
        }
    }

    private static function owner(array $user): string
    {
        if (empty($user['id']) || ($user['status'] ?? '') !== 'active'
            || !in_array($user['role'] ?? '', ['admin', 'manager'], true)) {
            throw new RuntimeException('Раздел PDF недоступен.', 403);
        }
        // Stable across logins, never shared by two accounts or transferred
        // to another employee on reassignment of a login.
        return hash('sha256', json_encode([$user['id'], $user['role'], $user['employeeId'] ?? '',
            $user['authSource'] ?? 'manual', $user['createdAt'] ?? ''], JSON_THROW_ON_ERROR));
    }

    private function jobId(array $user, string $generation): string
    {
        if (!preg_match('/^[a-zA-Z0-9_-]{16,100}$/D', $generation)) {
            throw new RuntimeException('Некорректный номер задания.', 400);
        }
        return hash_hmac('sha256', self::owner($user) . "\0" . $generation, $this->key);
    }

    private function seal(string $plain, string $context): string
    {
        $iv = random_bytes(12);
        $bytes = openssl_encrypt($plain, 'aes-256-gcm', $this->key, OPENSSL_RAW_DATA, $iv, $tag, $context);
        if ($bytes === false) throw new RuntimeException('Не удалось защитить документ.');
        return $iv . $tag . $bytes;
    }

    private function open(string $bytes, string $context): string
    {
        if (strlen($bytes) < 28) throw new RuntimeException('Повреждён документ.');
        $plain = openssl_decrypt(substr($bytes, 28), 'aes-256-gcm', $this->key, OPENSSL_RAW_DATA,
            substr($bytes, 0, 12), substr($bytes, 12, 16), $context);
        if ($plain === false) throw new RuntimeException('Не удалось проверить документ.');
        return $plain;
    }

    private function store(string $name, string $plain): void
    {
        $path = $this->dir . '/' . $name;
        $tmp = $path . '.tmp';
        $bytes = $this->seal($plain, $name);
        try {
            if (file_put_contents($tmp, $bytes) !== strlen($bytes) || !chmod($tmp, 0600) || !rename($tmp, $path)) {
                throw new RuntimeException('Не удалось записать документ.');
            }
        } finally { if (is_file($tmp)) @unlink($tmp); }
    }

    private function read(string $name): string
    {
        return $this->open((string) file_get_contents($this->dir . '/' . $name), $name);
    }

    private function locked(callable $change, bool $sweep = false)
    {
        $lock = fopen($this->dir . '/index.lock', 'c');
        if (!$lock || !flock($lock, LOCK_EX)) throw new RuntimeException('Не удалось открыть список PDF.');
        try {
            clearstatcache();
            $name = 'index.bin';
            $before = is_file($this->dir . '/' . $name) ? $this->read($name) : '[]';
            $jobs = json_decode($before, true, 16, JSON_THROW_ON_ERROR);
            $now = time();
            foreach ($jobs as $id => $job) {
                if ($job['until'] <= $now && ($job['state'] !== 'running' || !empty($job['external']))) unset($jobs[$id]);
            }
            $result = $change($jobs, $now);
            $next = json_encode($jobs, JSON_THROW_ON_ERROR);
            if ($before !== $next) $this->store($name, $next);
            // After committing the new index, remove stale payloads, including
            // files orphaned by an interrupted atomic write. No user paths.
            if ($sweep || $before !== $next) {
                foreach (scandir($this->dir) as $file) {
                    if (!preg_match('/^([a-f0-9]{64})\.(req|pdf)(\.tmp)?$/D', $file, $m)) continue;
                    $state = $jobs[$m[1]]['state'] ?? '';
                    $wanted = $m[2] === 'pdf' ? $state === 'ready' : in_array($state, ['waiting', 'running'], true);
                    if (!$wanted || isset($m[3])) @unlink($this->dir . '/' . $file);
                }
            }
            return $result;
        } finally { fclose($lock); }
    }

    private static function item(array $jobs, string $id): array
    {
        $job = $jobs[$id];
        $position = 0;
        if ($job['state'] === 'waiting') {
            foreach ($jobs as $key => $row) {
                if ($row['state'] === 'waiting') $position++;
                if ($key === $id) break;
            }
        }
        return ['id' => $id, 'state' => $job['state'], 'position' => $position, 'name' => $job['name'],
            'preview' => $job['preview'], 'createdAt' => $job['created'], 'expiresAt' => $job['until'],
            'retryAt' => $job['state'] === 'waiting' ? ($job['retryAt'] ?? 0) : 0];
    }

    private static function name(string $name): string
    {
        $name = preg_replace('/[\x00-\x1f\x7f\/\\\\:*?"<>|]+/u', '_', $name);
        $name = preg_replace('/\.(docx|pdf)$/iu', '', trim((string)$name));
        return (mb_substr($name, 0, 160) ?: 'Документ') . '.pdf';
    }

    public function submit(array $user, string $session, string $generation, string $body): array
    {
        $id = $this->jobId($user, $generation);
        $input = json_decode($body, true);
        if (!is_array($input) || !is_string($input['fileName'] ?? '')) {
            throw new RuntimeException('Некорректный запрос документа.', 400);
        }
        $name = self::name((string)($input['fileName'] ?? ''));
        $preview = !empty($input['previewOnly']);
        unset($input);
        $owner = self::owner($user);
        $digest = hash('sha256', $body);
        return $this->locked(function (&$jobs, $now) use ($id, $user, $owner, $session, $generation, $body, $name, $preview, $digest) {
            if (isset($jobs[$id])) {
                if ($jobs[$id]['digest'] !== $digest || $jobs[$id]['session'] !== $session) {
                    throw new RuntimeException('Этот номер задания уже использован.', 409);
                }
                return self::item($jobs, $id);
            }
            $pending = array_filter($jobs, fn($j) => in_array($j['state'], ['waiting','running'], true));
            if (count($pending) >= self::MAX_PENDING || count($jobs) >= 1024
                || count(array_filter($pending, fn($j) => $j['owner'] === $owner)) >= self::MAX_PERSONAL_PENDING
                || array_sum(array_column($jobs, 'bytes')) + strlen($body) > self::MAX_BYTES) {
                throw new RuntimeException('Очередь PDF заполнена. Повторите позже.', 429);
            }
            $this->store($id . '.req', $body);
            $jobs[$id] = ['userId' => $user['id'], 'owner' => $owner, 'session' => $session, 'generation' => $generation,
                'digest' => $digest, 'name' => $name, 'preview' => $preview, 'created' => $now,
                'until' => $now + self::WAIT_SECONDS, 'state' => 'waiting', 'bytes' => strlen($body)];
            return self::item($jobs, $id);
        });
    }

    // Machine and website installations issue different internal user IDs.
    // Pin the pair so a reassigned login does not inherit the previous inbox.
    public function bindLocalAccount(array $user, string $principal, string $local): void
    {
        self::owner($user);
        if (!preg_match('/^[a-f0-9]{64}$/D',$principal) || !preg_match('/^[a-f0-9]{64}$/D',$local)) {
            throw new RuntimeException('Не указан профиль.',403);
        }
        $pair = hash('sha256',json_encode([$local,$user['id'],$user['createdAt'] ?? ''],JSON_THROW_ON_ERROR));
        $this->locked(function () use ($principal,$pair) {
            $file = 'binding-' . $principal . '.bin';
            if (!is_file($this->dir . '/' . $file)) $this->store($file,$pair);
            elseif (!hash_equals($this->read($file),$pair)) throw new RuntimeException('Профиль изменён.',403);
        });
    }

    // Local renderers own their input and any side effects. These entries are
    // visible in the same index, but the web worker must never render them.
    public function publishLocal(array $user, array $row, string $pdf = ''): array
    {
        $owner = self::owner($user);
        $id = (string)($row['id'] ?? '');
        $state = $row['state'] ?? '';
        if (!preg_match('/^[a-f0-9]{64}$/D', $id)
            || !in_array($state, ['waiting','running','cancelled','failed','interrupted','ready'], true)
            || !is_string($row['name'] ?? null)) throw new RuntimeException('Некорректное задание.', 400);
        return $this->locked(function (&$jobs, $now) use ($owner,$id,$state,$pdf,$row) {
            $old = $jobs[$id] ?? null;
            if ($old) {
                if (empty($old['external']) || $old['owner'] !== $owner) throw new RuntimeException('Недоступно.',403);
                if (in_array($old['state'], ['ready','cancelled','failed'], true)
                    || ($old['state'] === 'running' && $state === 'waiting')) return self::item($jobs,$id);
            } elseif (count($jobs) >= 1024) throw new RuntimeException('Очередь заполнена.',429);
            $until = min((int)($row['expiresAt'] ?? 0), $now + self::KEEP_SECONDS);
            if ($until <= $now) throw new RuntimeException('Истёк срок хранения.', 409);
            $bytes = 0;
            if ($state === 'ready') {
                if (!str_starts_with($pdf,'%PDF-') || !str_contains(substr($pdf,-1024),'%%EOF')) {
                    throw new RuntimeException('Некорректный PDF.',400);
                }
                $bytes = strlen($pdf);
                if (array_sum(array_column($jobs,'bytes')) + $bytes > self::MAX_BYTES) {
                    throw new RuntimeException('Хранилище заполнено.',429);
                }
                $this->store($id . '.pdf', $pdf);
            }
            $jobs[$id] = ['external'=>true, 'owner'=>$owner, 'name'=>self::name($row['name']),
                'preview'=>!empty($row['preview']), 'state'=>$state, 'created'=>min($now,(int)($row['createdAt'] ?? $now)),
                'until'=>$until, 'bytes'=>$bytes, 'session'=>'', 'headers'=>[]];
            return self::item($jobs,$id);
        });
    }

    public function items(array $user): array
    {
        $owner = self::owner($user);
        return $this->locked(static function ($jobs) use ($owner) {
            $list = [];
            foreach (array_reverse($jobs, true) as $id => $job) {
                if ($job['owner'] === $owner) $list[] = self::item($jobs, $id);
            }
            return $list;
        });
    }

    public function cancel(array $user, string $generation, string $session): bool
    {
        $id = $this->jobId($user, $generation);
        return $this->locked(static function (&$jobs, $now) use ($id, $session) {
            if (!isset($jobs[$id]) || $jobs[$id]['session'] !== $session || $jobs[$id]['state'] !== 'waiting') return false;
            $jobs[$id]['state'] = 'cancelled';
            $jobs[$id]['until'] = $now + 3600;
            $jobs[$id]['bytes'] = 0;
            return true;
        });
    }

    private static function owned(array $jobs, string $owner, string $id): array
    {
        if (!isset($jobs[$id]) || $jobs[$id]['owner'] !== $owner) {
            throw new RuntimeException('Документ не найден или срок хранения истёк.', 404);
        }
        return $jobs[$id];
    }

    public function cancelWaiting(array $user, string $id): void
    {
        $owner = self::owner($user);
        $this->locked(static function (&$jobs, $now) use ($owner, $id) {
            $job = self::owned($jobs, $owner, $id);
            if ($job['state'] !== 'waiting') throw new RuntimeException('Задание уже снято с очереди.', 409);
            $jobs[$id]['state'] = 'cancelled';
            $jobs[$id]['until'] = $now + 3600;
            $jobs[$id]['bytes'] = 0;
        });
    }

    public function download(array $user, string $id, ?string $session = null): array
    {
        $owner = self::owner($user);
        return $this->locked(function ($jobs) use ($owner, $id, $session) {
            $job = self::owned($jobs, $owner, $id);
            if ($job['state'] !== 'ready') throw new RuntimeException('Документ ещё не готов.', 409);
            // A re-login can download the PDF but never inherit another session's
            // live preview control token, local path or save confirmation.
            $headers = ['Content-Type' => 'application/pdf',
                'Content-Disposition' => "attachment; filename=\"document.pdf\"; filename*=UTF-8''" . rawurlencode($job['name'])];
            if ($session !== null && hash_equals($job['session'], $session)) {
                $headers = $job['headers'] + $headers;
                if ($job['preview']) $headers['X-Document-Preview-Server-Time'] = (string)round(microtime(true) * 1000);
            }
            $headers['Cache-Control'] = 'no-store, private';
            return ['status' => 200, 'headers' => $headers, 'body' => $this->read($id . '.pdf')];
        });
    }

    private static function activeUser(array $job): ?array
    {
        if (gateway_database_demo_mode_enabled() || !is_readable(ais_auth_users_path())) {
            throw new RuntimeException('Не удалось проверить доступ к заданиям.');
        }
        foreach (ais_auth_load_users() as $candidate) {
            if (($candidate['id'] ?? '') !== $job['userId']) continue;
            if (($candidate['status'] ?? '') !== 'active') return null;
            $user = gateway_resolve_shared_auth_user(ais_auth_public_user($candidate));
            if (!in_array($user['role'], ['manager', 'admin'], true) || self::owner($user) !== $job['owner']) return null;
            if ($user['authSource'] === 'employee') {
                $contracts = gateway_shared_state_read_collection(gateway_record_locks_pdo(), 'contracts');
                $directory = gateway_build_employee_auth_directory($contracts);
                $employees = array_column($directory['employees'], null, 'id');
                if (($employees[$user['employeeId']]['access']['status'] ?? '') !== 'active') return null;
            }
            return $user;
        }
        return null;
    }

    private function finish(string $id, array $response): bool
    {
        return $this->locked(function (&$jobs, $now) use ($id, $response) {
            $job = &$jobs[$id];
            if ($job['state'] !== 'running') throw new RuntimeException('Неверное состояние задания.');
            $stage = gateway_response_header($response, 'X-AIS-PDF-Stage');
            $known = ['capacity', 'node-start', 'spawn', 'submit', 'put', 'commit', 'relay', 'status', 'read', 'ack', 'no-response', 'exception'];
            $stage = in_array($stage, $known, true) ? $stage : 'render';
            $deferred = $response['status'] === 202 && gateway_response_header($response, 'X-AIS-PDF-Deferred') === '1';
            // Keep only a small, encrypted, owner-independent technical trace.
            $job['trace'][] = ['at' => $now, 'stage' => $stage, 'status' => (int)$response['status'],
                'http' => (int)gateway_response_header($response, 'X-AIS-PDF-HTTP'),
                'exit' => (int)gateway_response_header($response, 'X-AIS-PDF-Exit'),
                'signal' => (int)gateway_response_header($response, 'X-AIS-PDF-Signal')];
            $job['trace'] = array_slice($job['trace'], -4);
            if ($deferred) {
                // One retry per admission window, no process sleeps and no
                // extension of the original TTL. Respect upstream Retry-After.
                $job['deferrals'] = min(5, ($job['deferrals'] ?? 0) + 1);
                $pause = min(900, 60 * (2 ** ($job['deferrals'] - 1)));
                $pause = max($pause, min(86400, (int)gateway_response_header($response, 'Retry-After')));
                $job['state'] = 'waiting';
                $job['retryAt'] = $now + $pause;
                return false;
            }
            $job['state'] = 'failed';
            $job['until'] = $now + self::WAIT_SECONDS;
            $job['bytes'] = 0;
            $pdf = $response['body'] ?? '';
            if ($response['status'] !== 200 || !str_starts_with($pdf, '%PDF-')
                || !str_contains(substr($pdf, -1024), '%%EOF')
                || !str_starts_with(strtolower(gateway_response_header($response, 'Content-Type')), 'application/pdf')
                || array_sum(array_column($jobs, 'bytes')) + strlen($pdf) > self::MAX_BYTES) return false;
            $this->store($id . '.pdf', $pdf);
            $job['state'] = 'ready';
            $job['until'] = $now + self::KEEP_SECONDS;
            $job['bytes'] = strlen($pdf);
            $file = gateway_response_header($response, 'X-Generated-Document-File-Name');
            if ($file !== '') $job['name'] = self::name(rawurldecode($file));
            $job['headers'] = array_filter($response['headers'], static fn($key) =>
                preg_match('/^(content-(type|disposition)|x-(generated-document-|document-|local-document-|yandex-disk-|additional-documents-))/i', $key),
                ARRAY_FILTER_USE_KEY);
            return true;
        });
    }

    // One cron invocation can finish a short queue. Never wait here for a
    // slot, a retry deadline or a new job. Reacquire the lock and check
    // capacity, relay health and current account permissions for each file.
    public function drain(?callable $resolve = null, ?callable $probe = null, ?callable $render = null): int
    {
        $start = hrtime(true);
        $completed = 0;
        while ($completed < 4 && hrtime(true) - $start < 150_000_000_000) {
            $result = $this->tick(null, $resolve, $probe, $render, $completed < 3);
            if (empty($result['pdfStored'])) break;
            unset($result); // do not hold the previous PDF during the next conversion
            $completed++;
        }
        return $completed;
    }

    // At most one execution per invocation. Both a waiting browser and the
    // independent CLI tick take the original cross-site conversion lock.
    // The short index lock is never held across a probe or a Node invocation.
    public function tick(?string $only = null, ?callable $resolve = null, ?callable $probe = null, ?callable $render = null,
        bool $batchContinues = false): ?array
    {
        $slot = fopen($this->data . '/lms-document-generation.lock', 'c');
        if (!$slot) throw new RuntimeException('Общая очередь недоступна.');
        if (!flock($slot, LOCK_EX | LOCK_NB)) {
            fclose($slot);
            return null;
        }
        try {
            $next = $this->locked(static function (&$jobs, $now) use ($only) {
                foreach ($jobs as $id => &$job) {
                    if (!empty($job['external'])) continue;
                    if ($job['state'] === 'running') {
                        // This process owns the exclusive lock. The old owner
                        // disappeared without confirming a save. Never replay it.
                        $job['state'] = 'interrupted';
                        $job['bytes'] = 0;
                        $job['until'] = $now + self::WAIT_SECONDS;
                    }
                    if ($job['state'] !== 'waiting') continue;
                    if (($only !== null && $id !== $only) || ($job['retryAt'] ?? 0) > $now) return null;
                    return [$id, $job];
                }
                return null;
            }, $only === null);
            if (!$next || !gateway_document_capacity()) return null;
            [$id, $job] = $next;
            $health = ($probe ?? 'gateway_document_relay_health')();
            if (empty($health['ok']) || ($health['pdf'] ?? 0) < 1) return null;
            $user = $resolve ? $resolve($job) : self::activeUser($job);
            if (!gateway_document_capacity()) return null;
            $hasNext = false;
            $claimed = $this->locked(static function (&$jobs, $now) use ($id, $user, $batchContinues, &$hasNext) {
                if (($jobs[$id]['state'] ?? '') !== 'waiting') return false;
                if (!$user || ($user['status'] ?? '') !== 'active'
                    || !in_array($user['role'] ?? '', ['admin', 'manager'], true)
                    || self::owner($user) !== $jobs[$id]['owner']) {
                    $jobs[$id]['state'] = 'failed';
                    $jobs[$id]['bytes'] = 0;
                    return false;
                }
                $jobs[$id]['state'] = 'running';
                if ($batchContinues) {
                    foreach ($jobs as $candidate) {
                        if (!empty($candidate['external'])) continue;
                        if ($candidate['state'] !== 'waiting') continue;
                        $hasNext = ($candidate['retryAt'] ?? 0) <= $now;
                        break;
                    }
                }
                return true;
            });
            if (!$claimed) return null;
            $headers = ['content-type' => 'application/json',
                'x-ais-user-id' => $user['id'], 'x-ais-user-role' => $user['role'],
                'x-ais-user-name' => $user['name'], 'x-ais-user-login' => $user['login'],
                'x-ais-employee-id' => $user['employeeId'] ?? '',
                'x-ais-session-id' => $job['session'], 'x-ais-document-backend' => 'server',
                'x-document-generation-id' => $job['generation']];
            if ($hasNext) $headers['x-ais-pdf-next'] = '1';
            try {
                $body = $this->read($id . '.req');
                if (!hash_equals($job['digest'], hash('sha256', $body))) throw new RuntimeException('Повреждён запрос.');
                $response = ($render ?? 'gateway_run_node')('/api/contracts/student-document', 'POST', $headers, $body, $slot);
                unset($body);
                $response['pdfStored'] = $this->finish($id, $response);
                return $response['status'] === 202 ? null : $response;
            } catch (Throwable $error) {
                $this->finish($id, ['status' => 500, 'headers' => ['X-AIS-PDF-Stage' => 'exception']]);
                throw $error;
            }
        } finally { fclose($slot); }
    }

    public function resume(array $user, string $session, string $generation): array
    {
        $id = $this->jobId($user, $generation);
        $owner = self::owner($user);
        $check = static function ($jobs) use ($id, $owner, $session) {
            $job = self::owned($jobs, $owner, $id);
            if ($job['session'] !== $session) throw new RuntimeException('Изменился сеанс. Откройте «Мои PDF».', 409);
            return self::item($jobs, $id);
        };
        $info = $this->locked($check);
        if ($info['state'] === 'waiting' && $info['position'] === 1) {
            // A disconnect is not a cancellation. A separate explicit cancel
            // operation still works without holding the PHP session lock.
            ignore_user_abort(true);
            $response = $this->tick($id);
            if ($response) {
                $response['headers']['Cache-Control'] = 'no-store, private';
                return $response;
            }
            $info = $this->locked($check);
        }
        if ($info['state'] === 'ready') return $this->download($user, $id, $session);
        if (in_array($info['state'], ['waiting','running'], true)) return self::waiting($info);
        throw new RuntimeException($info['state'] === 'cancelled' ? 'Формирование отменено.' :
            'Документ не сформирован. Проверьте раздел «Мои PDF».', 409);
    }

    public static function waiting(array $item): array
    {
        $reply = gateway_queue_response('waiting', max(1, $item['position']));
        $reply['body'] = json_encode(['state' => 'waiting', 'background' => true,
            'processing' => $item['state'] === 'running', 'position' => max(1, $item['position'])]);
        return $reply;
    }
}

function gateway_pdf_inbox(): AisPdfInbox
{
    return new AisPdfInbox(dirname(__DIR__, 2) . '/lms-runtime/data', ais_database_demo_mode_id_secret());
}
