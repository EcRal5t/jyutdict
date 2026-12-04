<?php
/**
 * Build and publish the CC BY-SA 4.0 open-data repository.
 * Compatible with PHP 7.4 and MySQL 5.7.
 */

function jyutdictOpenDataLoadConfig() {
    $configFile = __DIR__ . '/../config/common.php';
    if (is_file($configFile)) {
        require_once $configFile;
    }

    $repoDir = defined('OPEN_DATA_REPO_DIR')
        ? (string)OPEN_DATA_REPO_DIR
        : (string)(getenv('OPEN_DATA_REPO_DIR') ?: '');
    $gitBin = defined('OPEN_DATA_GIT_BIN')
        ? (string)OPEN_DATA_GIT_BIN
        : (string)(getenv('OPEN_DATA_GIT_BIN') ?: 'git');
    $authorName = defined('OPEN_DATA_GIT_AUTHOR_NAME')
        ? (string)OPEN_DATA_GIT_AUTHOR_NAME
        : (string)(getenv('OPEN_DATA_GIT_AUTHOR_NAME') ?: 'Jyutdict Bot');
    $authorEmail = defined('OPEN_DATA_GIT_AUTHOR_EMAIL')
        ? (string)OPEN_DATA_GIT_AUTHOR_EMAIL
        : (string)(getenv('OPEN_DATA_GIT_AUTHOR_EMAIL') ?: 'bot@jyutdict.org');

    return [
        'repo_dir' => rtrim(str_replace('\\', '/', trim($repoDir)), '/'),
        'git_bin' => trim($gitBin) !== '' ? trim($gitBin) : 'git',
        'author_name' => trim($authorName) !== '' ? trim($authorName) : 'Jyutdict Bot',
        'author_email' => trim($authorEmail) !== '' ? trim($authorEmail) : 'bot@jyutdict.org',
        'push_remote' => trim(defined('OPEN_DATA_PUSH_REMOTE')
            ? (string)OPEN_DATA_PUSH_REMOTE : (string)getenv('OPEN_DATA_PUSH_REMOTE')),
    ];
}

function jyutdictOpenDataAreaName(array $area) {
    $name = trim((string)($area['second'] ?? '') . (string)($area['third'] ?? ''));
    return $name !== '' ? $name : trim((string)($area['sheetname'] ?? ''));
}

function jyutdictOpenDataAreaFolderName(array $area) {
    $name = jyutdictOpenDataAreaName($area);
    if ($name === '' ||
        substr($name, -1) === '.' ||
        preg_match('/[\/\\\\:\*\?"<>|\x00-\x1F\x7F]/u', $name)) {
        throw new RuntimeException('Invalid location folder name for open-data export: ' . $name);
    }
    return (int)$area['id'] . '_' . $name;
}

function jyutdictOpenDataNormalizeConsent($value) {
    if ($value === null) {
        return null;
    }
    return (int)$value === 1;
}

function jyutdictOpenDataLoadArea(PDO $dbh, $areaId) {
    $stmt = $dbh->prepare(
        "SELECT a.`id`, a.`second`, a.`third`, a.`detailed_name`, a.`sheet_author`,
                a.`cc_by_sa_4_0_consent`, a.`sheetname`, a.`longitude`, a.`latitude`,
                a.`is_visible`, a.`sort_order`, a.`archived_at`, a.`current_release_id`,
                r.`release_no`, r.`source_type`, r.`source_date`, r.`source_filename`,
                r.`entry_count`, r.`character_count`, r.`syllable_count`,
                r.`toneless_syllable_count`, r.`rule_profile`, r.`rule_bundle_id`,
                j.`config_json`
         FROM `i_area_list` AS a
         LEFT JOIN `common_releases` AS r ON r.`id` = a.`current_release_id`
         LEFT JOIN `common_import_jobs` AS j ON j.`id` = r.`import_job_id`
         WHERE a.`id` = ?
         LIMIT 1"
    );
    $stmt->execute([(int)$areaId]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    if (!$row) {
        return null;
    }
    $row['id'] = (int)$row['id'];
    $row['is_visible'] = (int)$row['is_visible'];
    $row['longitude'] = (float)$row['longitude'];
    $row['latitude'] = (float)$row['latitude'];
    $row['cc_by_sa_4_0_consent'] = jyutdictOpenDataNormalizeConsent($row['cc_by_sa_4_0_consent']);
    $row['current_release_id'] = $row['current_release_id'] === null ? null : (int)$row['current_release_id'];
    $row['release_no'] = $row['release_no'] === null ? null : (int)$row['release_no'];
    foreach (['entry_count', 'character_count', 'syllable_count', 'toneless_syllable_count'] as $field) {
        $row[$field] = $row[$field] === null ? null : (int)$row[$field];
    }
    return $row;
}

function jyutdictOpenDataIsEligible(array $area) {
    return $area['cc_by_sa_4_0_consent'] === true &&
        (int)$area['is_visible'] === 1 &&
        $area['archived_at'] === null &&
        $area['current_release_id'] !== null;
}

function jyutdictOpenDataLoadEntries(PDO $dbh, $areaId) {
    $stmt = $dbh->prepare(
        "SELECT `chara`, `initial`, `nuclei`, `coda`, `tone`, `ipa`, `note`, `alt_group`
         FROM `common_entries`
         WHERE `area_id` = ?
         ORDER BY `display_order`, `id`"
    );
    $stmt->execute([(int)$areaId]);
    $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
    foreach ($rows as &$row) {
        $row['alt_group'] = $row['alt_group'] === null ? null : (int)$row['alt_group'];
    }
    unset($row);
    return $rows;
}

function jyutdictOpenDataComputeStats(array $area, array $entries) {
    $chars = [];
    $syllables = [];
    $toneless = [];
    foreach ($entries as $row) {
        $chars[$row['chara']] = true;
        $syllables[$row['initial'] . "\x1f" . $row['nuclei'] . "\x1f" . $row['coda'] . "\x1f" . $row['tone']] = true;
        $toneless[$row['initial'] . "\x1f" . $row['nuclei'] . "\x1f" . $row['coda']] = true;
    }
    return [
        'entry_count' => $area['entry_count'] !== null ? $area['entry_count'] : count($entries),
        'character_count' => $area['character_count'] !== null ? $area['character_count'] : count($chars),
        'syllable_count' => $area['syllable_count'] !== null ? $area['syllable_count'] : count($syllables),
        'toneless_syllable_count' => $area['toneless_syllable_count'] !== null
            ? $area['toneless_syllable_count']
            : count($toneless),
    ];
}

function jyutdictOpenDataFormatCoord($value) {
    $num = (float)$value;
    $str = rtrim(rtrim(sprintf('%.10F', $num), '0'), '.');
    $dotPos = strpos($str, '.');
    $decimals = $dotPos === false ? 0 : strlen(substr($str, $dotPos + 1));
    if ($decimals >= 4) {
        $str = rtrim(rtrim(sprintf('%.3F', round($num, 3)), '0'), '.');
    }
    return $str === '-0' ? '0' : $str;
}

function jyutdictOpenDataCommonCharRanks() {
    static $ranks = null;
    if ($ranks !== null) {
        return $ranks;
    }
    $ranks = [];
    $path = __DIR__ . '/../data/common_char_order.txt';
    if (!is_file($path)) {
        return $ranks;
    }
    $lines = file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    if (!is_array($lines)) {
        return $ranks;
    }
    foreach ($lines as $rank => $line) {
        $line = trim($line);
        if ($line === '') {
            continue;
        }
        $variants = preg_split('/[／\/]/u', $line);
        foreach ($variants as $char) {
            $char = trim($char);
            if ($char !== '' && !isset($ranks[$char])) {
                $ranks[$char] = $rank;
            }
        }
    }
    return $ranks;
}

function jyutdictOpenDataResolveToneMap(PDO $dbh, array $area) {
    if ($area['rule_bundle_id'] === null) {
        return null;
    }
    $stmt = $dbh->prepare('SELECT `payload_json` FROM `common_rule_bundles` WHERE `id` = ?');
    $stmt->execute([$area['rule_bundle_id']]);
    $payloadJson = $stmt->fetchColumn();
    if (!$payloadJson) {
        return null;
    }
    $bundle = json_decode((string)$payloadJson, true);
    $toneBook = $bundle['tones']['j2i'] ?? null;
    if (!is_array($toneBook)) {
        return null;
    }

    $config = json_decode((string)($area['config_json'] ?? ''), true);
    $profile = trim((string)($config['ruleProfiles'][0] ?? $area['rule_profile'] ?? ''));
    $entry = $toneBook[$profile] ?? [];
    if (empty($entry['舒聲']) && empty($entry['入聲'])) {
        return null;
    }
    return [
        '舒聲' => is_array($entry['舒聲'] ?? null) ? $entry['舒聲'] : [],
        '入聲' => is_array($entry['入聲'] ?? null) ? $entry['入聲'] : [],
    ];
}

function jyutdictOpenDataCleanTsvCell($value) {
    $text = (string)$value;
    $text = str_replace(["\r\n", "\r", "\n"], '\\n', $text);
    return str_replace("\t", ' ', $text);
}

function jyutdictOpenDataBuildTsv(array $entries) {
    $lines = ["chara\tjpp\tipa\talt_group\tnote"];
    foreach ($entries as $row) {
        $jpp = $row['initial'] . $row['nuclei'] . $row['coda'] . $row['tone'];
        $altGroup = $row['alt_group'] === null ? '' : (string)(int)$row['alt_group'];
        $lines[] = implode("\t", [
            jyutdictOpenDataCleanTsvCell($row['chara']),
            jyutdictOpenDataCleanTsvCell($jpp),
            jyutdictOpenDataCleanTsvCell($row['ipa']),
            $altGroup,
            jyutdictOpenDataCleanTsvCell($row['note']),
        ]);
    }
    return implode("\n", $lines) . "\n";
}

function jyutdictOpenDataEscapeMdCell($text) {
    $text = trim(str_replace(["\r\n", "\r", "\n", "\t"], ' ', (string)$text));
    return str_replace('|', '\\|', $text);
}

function jyutdictOpenDataEscapeMdInline($text) {
    return trim(str_replace(["\r\n", "\r", "\n", "\t"], ' ', (string)$text));
}

function jyutdictOpenDataMdCode($text, $escapePipe = true) {
    $clean = $escapePipe ? jyutdictOpenDataEscapeMdCell($text) : jyutdictOpenDataEscapeMdInline($text);
    if (strpos($clean, '`') !== false) {
        return '`` ' . $clean . ' ``';
    }
    return '`' . $clean . '`';
}

function jyutdictOpenDataCanonicalInitialSpecs() {
    static $spec = null;
    if ($spec !== null) {
        return $spec;
    }
    $groups = [
        ['b', 'p', 'ph', 'm', 'mb', 'rb', 'bb', 'vh', 'f', 'v', 'w'],
        ['d', 't', 'dd', 'z', 'c', 'zl', 'cl', 's', 'sl', 'th'],
        ['n', 'nd', 'rd', 'rs', 'l', 'rr'],
        ['zh', 'ch', 'sh', 'nr', 'zr', 'cr', 'sr', 'r'],
        ['nj', 'zj', 'cj', 'sj', 'hj', 'gn', 'jj', 'j'],
        ['g', 'k', 'kh', 'ng', 'ngg', 'rg', 'gg', 'gh', 'h', 'rh', '', '0', 'q'],
    ];
    $lookup = [];
    foreach ($groups as $gIdx => $items) {
        foreach ($items as $iIdx => $ini) {
            $lookup[$ini] = [$gIdx, $iIdx];
        }
    }
    $spec = ['groups' => $groups, 'lookup' => $lookup];
    return $spec;
}

function jyutdictOpenDataInitialSortKey($initial) {
    $spec = jyutdictOpenDataCanonicalInitialSpecs();
    $lookup = $spec['lookup'];

    if (isset($lookup[$initial])) {
        return [$lookup[$initial][0], $lookup[$initial][1], 0, $initial];
    }
    if (strlen($initial) > 1 && substr($initial, -1) === 'w') {
        $base = substr($initial, 0, -1);
        if (isset($lookup[$base])) {
            return [$lookup[$base][0], $lookup[$base][1], 1, $initial];
        }
    }
    if (strlen($initial) > 1 && substr($initial, -1) === 'v') {
        $base = substr($initial, 0, -1);
        if (isset($lookup[$base])) {
            return [$lookup[$base][0], $lookup[$base][1], 2, $initial];
        }
    }
    return [5, 999, 999, $initial];
}

function jyutdictOpenDataSortInitials(array $initials) {
    usort($initials, function ($left, $right) {
        $kl = jyutdictOpenDataInitialSortKey($left);
        $kr = jyutdictOpenDataInitialSortKey($right);
        for ($i = 0; $i < 3; $i++) {
            if ($kl[$i] !== $kr[$i]) {
                return $kl[$i] <=> $kr[$i];
            }
        }
        return strcmp($kl[3], $kr[3]);
    });
    return $initials;
}

function jyutdictOpenDataInitialGroups(array $sortedInitials) {
    if (!$sortedInitials) {
        return [];
    }
    $buckets = [];
    foreach ($sortedInitials as $ini) {
        $key = jyutdictOpenDataInitialSortKey($ini);
        $buckets[$key[0]][] = $ini;
    }
    ksort($buckets);
    $groups = array_values($buckets);

    $maxPerTable = 15;

    // Split any overly wide group first
    $split = [];
    foreach ($groups as $g) {
        $count = count($g);
        if ($count > $maxPerTable) {
            $parts = (int)ceil($count / $maxPerTable);
            $size = (int)ceil($count / $parts);
            foreach (array_chunk($g, $size) as $chunk) {
                $split[] = $chunk;
            }
        } else {
            $split[] = $g;
        }
    }
    $groups = $split;
    $n = count($groups);
    if ($n <= 1) {
        return $groups;
    }

    // Partition adjacent groups up to 15 columns: fewest sub-tables, largest minimum width, most balanced sizes
    $dp = array_fill(0, $n + 1, null);
    $dp[$n] = ['tables' => 0, 'minSize' => PHP_INT_MAX, 'sumSq' => 0, 'next' => $n];

    for ($i = $n - 1; $i >= 0; $i--) {
        $segLen = 0;
        $best = null;
        for ($j = $i; $j < $n; $j++) {
            $segLen += count($groups[$j]);
            if ($segLen > $maxPerTable) {
                break;
            }
            $tail = $dp[$j + 1];
            $tables = 1 + $tail['tables'];
            $minSize = min($segLen, $tail['minSize']);
            $sumSq = ($segLen * $segLen) + $tail['sumSq'];
            if (
                $best === null
                || $tables < $best['tables']
                || (
                    $tables === $best['tables']
                    && ($minSize > $best['minSize'] || ($minSize === $best['minSize'] && $sumSq < $best['sumSq']))
                )
            ) {
                $best = ['tables' => $tables, 'minSize' => $minSize, 'sumSq' => $sumSq, 'next' => $j + 1];
            }
        }
        $dp[$i] = $best;
    }

    $result = [];
    $idx = 0;
    while ($idx < $n) {
        $next = $dp[$idx]['next'];
        $merged = [];
        for ($k = $idx; $k < $next; $k++) {
            $merged = array_merge($merged, $groups[$k]);
        }
        $result[] = $merged;
        $idx = $next;
    }

    return $result;
}

function jyutdictOpenDataClassifyFinal($nuclei, $coda) {
    if (in_array($coda, ['p', 't', 'k', 'h'], true)) {
        return '入聲韻';
    }
    if (in_array($coda, ['m', 'n', 'ng', 'gn', 'nn'], true)) {
        return '陽聲韻';
    }
    if ($coda === '' && in_array($nuclei, ['m', 'n', 'ng'], true)) {
        return '陽聲韻';
    }
    return '陰聲韻';
}

function jyutdictOpenDataSortFinals(array $finalMeta) {
    static $nucleusOrder = null;
    static $codaOrder = null;
    if ($nucleusOrder === null) {
        $nucleiList = [
            'i', 'yu', 'y', 'ii', 'ur', 'uu', 'u',
            'ee', 'ew', 'e', 'eo', 'oe', 'ea', 'o',
            'ae', 'a', 'aa', 'oa', 'm', 'n', 'ng',
        ];
        $nucleusOrder = array_flip($nucleiList);
        $codaList = ['', 'i', 'u', 'y', 'm', 'n', 'ng', 'gn', 'nn', 'p', 't', 'k', 'h'];
        $codaOrder = array_flip($codaList);
    }

    $keys = array_keys($finalMeta);
    usort($keys, function ($a, $b) use ($finalMeta, $nucleusOrder, $codaOrder) {
        $left = $finalMeta[$a];
        $right = $finalMeta[$b];
        $ln = $nucleusOrder[$left['nuclei']] ?? 999;
        $rn = $nucleusOrder[$right['nuclei']] ?? 999;
        if ($ln !== $rn) {
            return $ln <=> $rn;
        }
        $lc = $codaOrder[$left['coda']] ?? 999;
        $rc = $codaOrder[$right['coda']] ?? 999;
        if ($lc !== $rc) {
            return $lc <=> $rc;
        }
        return strcmp($a, $b);
    });
    return $keys;
}

function jyutdictOpenDataBestByCommonOrder(array $candidates, array $charRanks) {
    $best = null;
    $bestRank = PHP_INT_MAX;
    foreach ($candidates as $entry) {
        $rank = $charRanks[$entry['chara']] ?? PHP_INT_MAX;
        if ($best === null || $rank < $bestRank) {
            $best = $entry;
            $bestRank = $rank;
        }
    }
    return $best;
}

function jyutdictOpenDataPickCellEntry(array $cellEntries, array $charRanks) {
    $plain = array_values(array_filter($cellEntries, function ($entry) {
        return trim((string)$entry['note']) === '';
    }));
    if ($plain) {
        $picked = jyutdictOpenDataBestByCommonOrder($plain, $charRanks);
        return ['chara' => $picked['chara'], 'note' => '', 'jpp' => $picked['jpp']];
    }
    $picked = jyutdictOpenDataBestByCommonOrder($cellEntries, $charRanks);
    return [
        'chara' => $picked['chara'],
        'note' => trim((string)$picked['note']),
        'jpp' => $picked['jpp'],
    ];
}

function jyutdictOpenDataBuildLocationReadme(array $area, array $entries, ?array $toneMap) {
    $name = jyutdictOpenDataAreaName($area);
    $stats = jyutdictOpenDataComputeStats($area, $entries);
    $charRanks = jyutdictOpenDataCommonCharRanks();

    $lines = ["# {$name}", ''];
    $lines[] = '> 授權協議：CC BY-SA 4.0';
    $lines[] = '';

    $metaLines = [];
    if (!empty($area['detailed_name'])) {
        $metaLines[] = '- 地點：' . jyutdictOpenDataEscapeMdInline($area['detailed_name']);
    }
    if ((float)($area['longitude'] ?? 0) != 0.0 || (float)($area['latitude'] ?? 0) != 0.0) {
        $metaLines[] = '- 經緯度：' .
            jyutdictOpenDataFormatCoord($area['longitude']) . ' ' .
            jyutdictOpenDataFormatCoord($area['latitude']);
    }
    if (!empty($area['sheet_author'])) {
        $metaLines[] = '- 字表作者：' . jyutdictOpenDataEscapeMdInline($area['sheet_author']);
    }
    if (!empty($area['source_date'])) {
        $versionSuffix = $area['release_no'] !== null ? "（Release #{$area['release_no']}）" : '';
        $metaLines[] = '- 版本：' . $area['source_date'] . $versionSuffix;
    } elseif ($area['release_no'] !== null) {
        $metaLines[] = '- 版本：Release #' . $area['release_no'];
    }
    $metaLines[] = '- 字數：' . $stats['character_count'];
    $metaLines[] = '- 音節數：' . $stats['syllable_count'];
    $metaLines[] = '- 不帶調音節數：' . $stats['toneless_syllable_count'];
    $metaLines[] = '- 條目數：' . $stats['entry_count'];
    $lines = array_merge($lines, $metaLines, ['']);

    $sectionNo = 1;

    if ($toneMap !== null) {
        $lines[] = "## {$sectionNo}. 聲調對照表";
        $lines[] = '';
        $lines[] = '| 類別 | 調號 | 調值 |';
        $lines[] = '| --- | --- | --- |';
        foreach (['舒聲', '入聲'] as $category) {
            foreach ($toneMap[$category] as $tone => $pitch) {
                $lines[] = '| ' . $category . ' | ' . jyutdictOpenDataMdCode($tone) . ' | ' .
                    jyutdictOpenDataEscapeMdCell((string)$pitch) . ' |';
            }
        }
        $lines[] = '';
        $sectionNo++;
    }

    $initialSet = [];
    $finalMeta = [];
    $cellBuckets = [];
    foreach ($entries as $row) {
        $ini = (string)$row['initial'];
        $nuc = (string)$row['nuclei'];
        $cod = (string)$row['coda'];
        $final = $nuc . $cod;

        $initialSet[$ini] = true;
        if (!isset($finalMeta[$final])) {
            $finalMeta[$final] = [
                'nuclei' => $nuc,
                'coda' => $cod,
                'group' => jyutdictOpenDataClassifyFinal($nuc, $cod),
            ];
        }
        $cellBuckets[$ini . "\x1f" . $final][] = [
            'chara' => (string)$row['chara'],
            'note' => (string)$row['note'],
            'jpp' => $ini . $final . (string)$row['tone'],
        ];
    }

    $sortedInitials = jyutdictOpenDataSortInitials(array_keys($initialSet));
    $sortedFinals = jyutdictOpenDataSortFinals($finalMeta);
    $finalsByGroup = ['陰聲韻' => [], '陽聲韻' => [], '入聲韻' => []];
    foreach ($sortedFinals as $final) {
        $finalsByGroup[$finalMeta[$final]['group']][] = $final;
    }

    $lines[] = "## {$sectionNo}. 聲母韻母匯總";
    $lines[] = '';
    $initialLabels = array_map(function ($ini) {
        return jyutdictOpenDataMdCode($ini === '' ? '∅' : $ini, false);
    }, $sortedInitials);
    $lines[] = '- 聲母（' . count($sortedInitials) . ' 個）：' . implode('、', $initialLabels);
    foreach (['陰聲韻', '陽聲韻', '入聲韻'] as $groupName) {
        if (!$finalsByGroup[$groupName]) {
            continue;
        }
        $labels = array_map(function ($f) {
            return jyutdictOpenDataMdCode($f, false);
        }, $finalsByGroup[$groupName]);
        $lines[] = '- ' . $groupName . '（' . count($labels) . ' 個）：' . implode('、', $labels);
    }
    $lines[] = '';
    $sectionNo++;

    $lines[] = "## {$sectionNo}. 聲韻配合表";
    $lines[] = '';
    $lines[] = '> 橫軸為聲母（`∅` 為零聲母），縱軸為不帶調韻母。每格按不含註釋的常用字順取一；若該音節均帶註釋則取常用字順首並於子表下方附註釋。';
    $lines[] = '';

    $initialChunks = jyutdictOpenDataInitialGroups($sortedInitials);
    $chunkTotal = count($initialChunks);

    foreach (['陰聲韻', '陽聲韻', '入聲韻'] as $groupName) {
        $groupFinals = $finalsByGroup[$groupName];
        if (!$groupFinals) {
            continue;
        }
        foreach ($initialChunks as $chunkIndex => $chunkInitials) {
            $activeFinals = [];
            $activeInitialsMap = [];
            foreach ($groupFinals as $final) {
                $rowHasValue = false;
                foreach ($chunkInitials as $ini) {
                    if (!empty($cellBuckets[$ini . "\x1f" . $final])) {
                        $rowHasValue = true;
                        $activeInitialsMap[$ini] = true;
                    }
                }
                if ($rowHasValue) {
                    $activeFinals[] = $final;
                }
            }
            if (!$activeFinals) {
                continue;
            }
            $activeInitials = array_values(array_filter($chunkInitials, function ($ini) use ($activeInitialsMap) {
                return isset($activeInitialsMap[$ini]);
            }));

            $iniHeaderPreview = implode(' ', array_map(function ($ini) {
                return $ini === '' ? '∅' : $ini;
            }, $activeInitials));
            $subIndex = $chunkIndex + 1;
            $suffix = $chunkTotal > 1 ? "（{$subIndex}/{$chunkTotal}：{$iniHeaderPreview}）" : '';
            $lines[] = "### {$groupName}{$suffix}";
            $lines[] = '';

            $headerCells = array_merge(['韻母 \\ 聲母'], array_map(function ($ini) {
                return jyutdictOpenDataMdCode($ini === '' ? '∅' : $ini);
            }, $activeInitials));
            $lines[] = '| ' . implode(' | ', $headerCells) . ' |';
            $lines[] = '| ' . implode(' | ', array_fill(0, count($headerCells), '---')) . ' |';

            $footnotes = [];
            foreach ($activeFinals as $final) {
                $rowCells = [jyutdictOpenDataMdCode($final)];
                foreach ($activeInitials as $ini) {
                    $key = $ini . "\x1f" . $final;
                    if (empty($cellBuckets[$key])) {
                        $rowCells[] = '';
                        continue;
                    }
                    $picked = jyutdictOpenDataPickCellEntry($cellBuckets[$key], $charRanks);
                    $cellText = jyutdictOpenDataEscapeMdCell($picked['chara']);
                    if ($picked['note'] !== '') {
                        $fnNo = count($footnotes) + 1;
                        $cellText .= "[{$fnNo}]";
                        $footnotes[] = [
                            'no' => $fnNo,
                            'chara' => $picked['chara'],
                            'jpp' => $picked['jpp'],
                            'note' => $picked['note'],
                        ];
                    }
                    $rowCells[] = $cellText;
                }
                $lines[] = '| ' . implode(' | ', $rowCells) . ' |';
            }
            $lines[] = '';

            if ($footnotes) {
                foreach ($footnotes as $fn) {
                    $lines[] = '- [' . $fn['no'] . '] ' . jyutdictOpenDataEscapeMdInline($fn['chara']) .
                        '（' . jyutdictOpenDataMdCode($fn['jpp'], false) . '）：' .
                        jyutdictOpenDataEscapeMdInline($fn['note']);
                }
                $lines[] = '';
            }
        }
    }

    return implode("\n", $lines);
}

function jyutdictOpenDataLicenseText() {
    return <<<TEXT
Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)

SPDX-License-Identifier: CC-BY-SA-4.0
Canonical Legal Code: https://creativecommons.org/licenses/by-sa/4.0/legalcode

This repository publishes open-licensed Cantonese/Yue dialect character tables
from Jyutdict (泛粵大典) whose authors have explicitly consented to release
under the Creative Commons Attribution-ShareAlike 4.0 International License.

You are free to:
  - Share — copy and redistribute the material in any medium or format
  - Adapt — remix, transform, and build upon the material for any purpose,
    even commercially.

Under the following terms:
  - Attribution — You must give appropriate credit (including the location
    name, the sheet author listed in each folder's README.md, and a link to
    this repository), provide a link to the license, and indicate if changes
    were made.
  - ShareAlike — If you remix, transform, or build upon the material, you must
    distribute your contributions under the same license as the original.

TEXT;
}

function jyutdictOpenDataParseFolderSummary($folderName, $raw) {
    $detailedName = '';
    $author = '';
    $version = '';
    $chars = '';
    $nonCc = strpos($raw, '<!-- jyutdict-non-cc-notice-start -->') !== false;

    foreach (preg_split('/\r?\n/', $raw) as $line) {
        if (preg_match('/^- 地點：(.+)$/u', $line, $m)) {
            $detailedName = trim($m[1]);
        } elseif (preg_match('/^- 字表作者：(.+)$/u', $line, $m)) {
            $author = trim($m[1]);
        } elseif (preg_match('/^- 版本：(.+)$/u', $line, $m)) {
            $version = trim($m[1]);
        } elseif (preg_match('/^- 字數：(\d+)$/u', $line, $m)) {
            $chars = trim($m[1]);
        }
    }

    if ($nonCc) {
        $version = $version !== '' ? "{$version}（已有非 CC 新版）" : '已有非 CC 新版';
    }

    return [
        'folder' => $folderName,
        'detailed_name' => $detailedName,
        'author' => $author,
        'version' => $version,
        'chars' => $chars,
    ];
}

function jyutdictOpenDataBuildRootReadme(array $readmes, array $orderMap) {
    $entries = [];
    foreach ($readmes as $folder => $raw) {
        $entries[] = jyutdictOpenDataParseFolderSummary($folder, $raw);
    }

    usort($entries, function ($a, $b) use ($orderMap) {
        $oa = $orderMap[$a['folder']] ?? 999999;
        $ob = $orderMap[$b['folder']] ?? 999999;
        if ($oa !== $ob) {
            return $oa <=> $ob;
        }
        return strcmp($a['folder'], $b['folder']);
    });

    $lines = [
        '# 泛粵開放字表',
        '',
        '本倉庫自動收錄 [泛粵大典](https://jyutdict.org) 中已取得作者明確授權以 CC BY-SA 4.0 開放之各地區通用字表。',
        '',
        '各文件均由程序自動轉換生成。',
        '',
        '## 目錄結構與格式',
        '',
        '字表文件存放於各地點目錄；目錄以固定地點編號加地名命名，含二文件：',
        '',
        '- `<地點編號>_<地名>.tsv`：Tab 分隔，欄位固定為 `chara`、`jpp`、`ipa`、`alt_group`、`note`',
        '  - `chara`：字頭',
        '  - `jpp`：[擴展粵拼](https://jyutdict.org/about/jpp)',
        '  - `ipa`：國際音標',
        '  - `alt_group`：又音分組編號（同一字頭下同號代表同義又音，異號或留空為獨立音義）',
        '  - `note`：注釋，可以是對字頭的解釋，也可以是該讀音的補充說明或實例',
        '- `README.md`：該地點之元數據、聲調對照表（若有）、聲母韻母匯總，與聲韻配合表。',
        '',
        '## 已收錄地點（' . count($entries) . ' 個）',
        '',
        '| 地點 | 全名 | 字表作者 | 版本 | 字數 |',
        '| --- | --- | --- | --- | ---: |',
    ];

    foreach ($entries as $entry) {
        $encoded = rawurlencode($entry['folder']);
        $label = preg_replace('/^[1-9][0-9]*_/', '', $entry['folder']);
        $label = addcslashes(jyutdictOpenDataEscapeMdCell($label), '[]');
        $link = "[{$label}](./sheets/{$encoded}/)";
        $lines[] = '| ' . $link . ' | ' .
            jyutdictOpenDataEscapeMdCell($entry['detailed_name']) . ' | ' .
            jyutdictOpenDataEscapeMdCell($entry['author'] ?: '—') . ' | ' .
            jyutdictOpenDataEscapeMdCell($entry['version'] ?: '—') . ' | ' .
            jyutdictOpenDataEscapeMdCell($entry['chars'] ?: '—') . ' |';
    }

    $lines[] = '';
    $lines[] = '## 授權與引用';
    $lines[] = '';
    $lines[] = '本倉庫數據均依 [CC BY-SA 4.0](./LICENSE) 協議開放。使用或衍生時請註明來源（`https://github.com/JyutdictEB/JyutdictOpenData`）、對應地點 `README.md` 載明之字表作者及授權協議，並以相同協議分享衍生作品。';
    $lines[] = '';
    return implode("\n", $lines);
}

function jyutdictOpenDataWriteFile($path, $content) {
    $dir = dirname($path);
    if (!is_dir($dir) && !mkdir($dir, 0775, true) && !is_dir($dir)) {
        throw new RuntimeException('Unable to create directory: ' . $dir);
    }
    if (file_put_contents($path, $content) !== strlen($content)) {
        throw new RuntimeException('Unable to write file: ' . $path);
    }
}

function jyutdictOpenDataMarkNonCcUpdate($existing, array $area) {
    $versionInfo = [];
    if (!empty($area['source_date'])) {
        $versionInfo[] = $area['source_date'];
    }
    if ($area['release_no'] !== null) {
        $versionInfo[] = 'Release #' . $area['release_no'];
    }
    $suffix = $versionInfo ? '（' . implode('，', $versionInfo) . '）' : '';
    $notice = "<!-- jyutdict-non-cc-notice-start -->\n" .
        "> **注意**：本字表已有新版本{$suffix}，但保留所有權，未依 CC BY-SA 4.0 授權納入本倉庫；下方保留的仍為此前最後一個 CC 授權版本。\n" .
        "<!-- jyutdict-non-cc-notice-end -->";

    if (preg_match('/<!-- jyutdict-non-cc-notice-start -->.*?<!-- jyutdict-non-cc-notice-end -->/s', $existing)) {
        return preg_replace(
            '/<!-- jyutdict-non-cc-notice-start -->.*?<!-- jyutdict-non-cc-notice-end -->/s',
            $notice,
            $existing,
            1
        );
    }
    if (preg_match('/^(# .+?)(?:\r?\n){1,2}/u', $existing, $m)) {
        return $m[1] . "\n\n" . $notice . "\n\n" . substr($existing, strlen($m[0]));
    }
    return $notice . "\n\n" . $existing;
}

function jyutdictOpenDataRunGit(array $config, array $args, $stdin = null, $allowMissingHead = false) {
    $repoDir = $config['repo_dir'];
    $command = array_merge([
        $config['git_bin'],
        '-C', $repoDir,
        '--literal-pathspecs',
        '-c', 'safe.directory=' . $repoDir,
        '-c', 'core.ignoreCase=false',
        '-c', 'user.name=' . $config['author_name'],
        '-c', 'user.email=' . $config['author_email'],
        '-c', 'credential.interactive=false',
    ], $args);

    $stderr = tmpfile();
    if ($stderr === false) {
        throw new RuntimeException('Unable to open Git error stream');
    }
    $priorIndex = getenv('GIT_INDEX_FILE', true);
    if (isset($config['index_file'])) {
        putenv('GIT_INDEX_FILE=' . $config['index_file']);
    }
    try {
        $process = proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => $stderr], $pipes, $repoDir);
    } finally {
        if (isset($config['index_file'])) {
            putenv($priorIndex === false ? 'GIT_INDEX_FILE' : 'GIT_INDEX_FILE=' . $priorIndex);
        }
    }
    if (!is_resource($process)) {
        fclose($stderr);
        throw new RuntimeException('Unable to launch git process');
    }
    if ($stdin !== null) {
        fwrite($pipes[0], $stdin);
    }
    fclose($pipes[0]);
    $stdout = stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    $exitCode = proc_close($process);
    rewind($stderr);
    $error = stream_get_contents($stderr);
    fclose($stderr);

    if ($exitCode !== 0 && !($allowMissingHead && $exitCode === 1)) {
        throw new RuntimeException('Git ' . $args[0] . ' failed: ' . trim($error ?: $stdout));
    }
    return $stdout;
}

function jyutdictOpenDataWithRepoLock(array $config, callable $callback) {
    $lock = fopen($config['repo_dir'] . '/.git/jyutdict-open-data.lock', 'c');
    if ($lock === false) {
        throw new RuntimeException('Unable to open open-data repository lock');
    }
    try {
        if (!flock($lock, LOCK_EX)) {
            throw new RuntimeException('Unable to acquire open-data repository lock');
        }
        return $callback();
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function jyutdictOpenDataLegacyOwners(PDO $dbh, array $catalog, array $legacyFolders) {
    $owners = [];
    if (!$legacyFolders) {
        return $owners;
    }
    $legacy = array_fill_keys($legacyFolders, true);
    foreach ($catalog as $id => $area) {
        $name = jyutdictOpenDataAreaName($area);
        if (isset($legacy[$name])) {
            $owners[$name][$id] = true;
        }
    }
    $events = $dbh->query(
        "SELECT area_id, before_json
         FROM admin_maintenance_events
         WHERE action = 'location_update' AND status = 'success'"
    );
    while ($event = $events->fetch()) {
        $id = (int)$event['area_id'];
        $before = json_decode((string)$event['before_json'], true);
        if (isset($catalog[$id]) && is_array($before)) {
            $name = jyutdictOpenDataAreaName($before);
            if (isset($legacy[$name])) {
                $owners[$name][$id] = true;
            }
        }
    }
    return $owners;
}

function jyutdictOpenDataBuildPlan(PDO $dbh, array $config, $head, array $tracked, ?int $areaId) {
    $readmes = [];
    $oldFolders = [];
    $legacyFolders = [];
    foreach ($tracked as $path => $_) {
        if (preg_match('~^sheets/([^/]+)/README\.md$~u', $path, $match)) {
            $folder = $match[1];
            if (!isset($tracked["sheets/{$folder}/{$folder}.tsv"])) {
                continue;
            }
            $readmes[$folder] = jyutdictOpenDataRunGit($config, ['show', $head . ':' . $path]);
            if (preg_match('/^([1-9][0-9]*)_/', $folder, $match)) {
                $oldFolders[(int)$match[1]][] = $folder;
            } else {
                $legacyFolders[] = $folder;
            }
        }
    }

    // Acquiring the repository lock before this snapshot keeps successive syncs in order.
    $dbh->exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    $dbh->beginTransaction();
    try {
        $catalog = $dbh->query(
            'SELECT id, second, third, sheetname, cc_by_sa_4_0_consent, is_visible, archived_at, current_release_id
             FROM i_area_list ORDER BY sort_order, id'
        )->fetchAll(PDO::FETCH_UNIQUE | PDO::FETCH_ASSOC);
        if ($areaId !== null && !isset($catalog[$areaId])) {
            throw new RuntimeException('Target location not found for open-data sync');
        }
        foreach (jyutdictOpenDataLegacyOwners($dbh, $catalog, $legacyFolders) as $folder => $owners) {
            if (count($owners) === 1) {
                $oldFolders[array_key_first($owners)][] = $folder;
            }
        }

        $changes = [];
        $locations = [];
        $orderMap = [];
        $position = 0;
        foreach ($catalog as $id => $summary) {
            $position++;
            foreach ($oldFolders[$id] ?? [] as $oldFolder) {
                $orderMap[$oldFolder] = $position;
            }
            if ($areaId !== null && $id !== $areaId) {
                continue;
            }
            $summary['cc_by_sa_4_0_consent'] = jyutdictOpenDataNormalizeConsent($summary['cc_by_sa_4_0_consent']);
            $eligible = jyutdictOpenDataIsEligible($summary);
            $previous = $oldFolders[$id] ?? [];
            if (!$eligible && !$previous) {
                continue;
            }

            $area = jyutdictOpenDataLoadArea($dbh, $id);
            $folder = jyutdictOpenDataAreaFolderName($area);
            $orderMap[$folder] = $position;
            $path = "sheets/{$folder}";
            $action = $eligible ? 'published' : 'preserved';
            if ($eligible) {
                $entries = jyutdictOpenDataLoadEntries($dbh, $id);
                $tsv = jyutdictOpenDataBuildTsv($entries);
                $readme = jyutdictOpenDataBuildLocationReadme($area, $entries, jyutdictOpenDataResolveToneMap($dbh, $area));
            } else {
                if (count($previous) !== 1) {
                    throw new RuntimeException('Multiple archived sheet folders found for location ' . $id);
                }
                $oldFolder = $previous[0];
                $tsv = $oldFolder === $folder ? null : jyutdictOpenDataRunGit(
                    $config, ['show', "{$head}:sheets/{$oldFolder}/{$oldFolder}.tsv"]
                );
                $readme = $readmes[$oldFolder];
                if ($oldFolder !== $folder) {
                    $readme = '# ' . jyutdictOpenDataAreaName($area) . substr($readme, strcspn($readme, "\r\n"));
                }
                preg_match('/^- 版本：[^\r\n]*Release #(\d+)/m', $readme, $version);
                if ($area['cc_by_sa_4_0_consent'] !== true && $area['release_no'] > (int)($version[1] ?? 0)) {
                    $readme = jyutdictOpenDataMarkNonCcUpdate($readme, $area);
                    $action = 'marked_non_cc';
                }
            }

            foreach ($previous as $oldFolder) {
                if ($oldFolder !== $folder) {
                    $changes["sheets/{$oldFolder}/{$oldFolder}.tsv"] = null;
                    $changes["sheets/{$oldFolder}/README.md"] = null;
                    unset($readmes[$oldFolder]);
                }
            }
            if ($tsv !== null) {
                $changes["{$path}/{$folder}.tsv"] = $tsv;
            }
            $changes["{$path}/README.md"] = $readme;
            $readmes[$folder] = $readme;
            $locations[] = [
                'id' => $id,
                'folder' => $folder,
                'action' => $action,
            ];
        }
        $dbh->commit();
    } catch (Throwable $error) {
        $dbh->rollBack();
        throw $error;
    }

    if ($locations || $areaId === null) {
        $changes['LICENSE'] = jyutdictOpenDataLicenseText();
        $changes['README.md'] = jyutdictOpenDataBuildRootReadme($readmes, $orderMap);
        if (isset($tracked['CITATION.cff'])) {
            $changes['CITATION.cff'] = null;
        }
    }
    return ['changes' => $changes, 'locations' => $locations];
}

function jyutdictOpenDataCommit(array $config, $head, array $changes, $message) {
    $repoDir = $config['repo_dir'];
    if (!$changes) {
        return null;
    }

    $paths = array_keys($changes);
    $status = jyutdictOpenDataRunGit($config, array_merge(
        ['status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--'], $paths
    ));
    if ($status !== '') {
        throw new RuntimeException('Generated paths have local changes: ' . trim($status));
    }

    // Commit from HEAD without pulling unrelated staged changes into the export.
    $indexFile = tempnam($repoDir . '/.git', 'jyutdict-index-');
    if ($indexFile === false || !unlink($indexFile)) {
        throw new RuntimeException('Unable to allocate temporary open-data Git index');
    }
    $indexConfig = array_merge($config, ['index_file' => $indexFile]);
    $originals = [];
    try {
        foreach ($changes as $path => $content) {
            $absolutePath = $repoDir . '/' . $path;
            $original = is_file($absolutePath) ? file_get_contents($absolutePath) : null;
            if ($original === false || is_link($absolutePath)) {
                throw new RuntimeException('Unable to read generated path: ' . $path);
            }
            if ($content === $original) {
                continue;
            }
            $originals[$path] = $original;
            if ($content !== null) {
                jyutdictOpenDataWriteFile($absolutePath, $content);
            } else {
                if (!unlink($absolutePath)) {
                    throw new RuntimeException('Unable to remove generated path: ' . $path);
                }
                // Release the old directory spelling before a case-only rename.
                if (strpos($path, 'sheets/') === 0) {
                    @rmdir(dirname($absolutePath));
                }
            }
        }
        if (!$originals) {
            return null;
        }
        $paths = array_keys($originals);
        jyutdictOpenDataRunGit($indexConfig, ['read-tree', $head !== '' ? $head : '--empty']);
        $removed = array_keys(array_filter(array_intersect_key($changes, $originals), function ($content) {
            return $content === null;
        }));
        $written = array_diff($paths, $removed);
        if ($removed) {
            jyutdictOpenDataRunGit($indexConfig, array_merge(['update-index', '--force-remove', '--'], $removed));
        }
        if ($written) {
            jyutdictOpenDataRunGit($indexConfig, array_merge(['add', '--'], $written));
        }
        $staged = jyutdictOpenDataRunGit($indexConfig, ['diff', '--cached', '--name-only']);
        if ($staged === '') {
            return null;
        }
        jyutdictOpenDataRunGit($indexConfig, ['commit', '-F', '-'], $message . "\n");
    } catch (Throwable $error) {
        if ($originals) {
            foreach (array_reverse($originals, true) as $path => $original) {
                $absolutePath = $repoDir . '/' . $path;
                if ($original !== null) {
                    jyutdictOpenDataWriteFile($absolutePath, $original);
                } elseif (is_file($absolutePath)) {
                    if (!unlink($absolutePath)) {
                        throw new RuntimeException('Unable to restore generated path: ' . $path, 0, $error);
                    }
                    if (strpos($path, 'sheets/') === 0) {
                        @rmdir(dirname($absolutePath));
                    }
                }
            }
        }
        throw $error;
    } finally {
        if (is_file($indexFile)) {
            unlink($indexFile);
        }
    }
    jyutdictOpenDataRunGit($config, array_merge(['reset', '-q', 'HEAD', '--'], $paths));
    return trim(jyutdictOpenDataRunGit($config, ['rev-parse', '--short', 'HEAD']));
}

function jyutdictOpenDataSync(PDO $dbh, array $config, ?int $areaId, $apply, $message = '') {
    $repoDir = $config['repo_dir'];
    if ($repoDir === '') {
        return ['status' => 'disabled'];
    }
    if (!is_dir($repoDir . '/.git') && $apply) {
        throw new RuntimeException('Open-data Git repository is not initialized');
    }

    $build = function () use ($dbh, $config, $areaId, $apply, $message, $repoDir) {
        $tracked = [];
        $head = is_dir($repoDir . '/.git')
            ? trim(jyutdictOpenDataRunGit($config, ['rev-parse', '--verify', '--quiet', 'HEAD'], null, true)) : '';
        if ($head !== '') {
            $paths = jyutdictOpenDataRunGit($config, ['ls-tree', '-r', '-z', '--name-only', $head]);
            $tracked = array_fill_keys(explode("\0", $paths), true);
        }
        $plan = jyutdictOpenDataBuildPlan($dbh, $config, $head, $tracked, $areaId);
        $result = ['status' => 'dry-run', 'locations' => $plan['locations']];
        if (!$apply) {
            return $result;
        }
        $label = $areaId === null ? 'Sync CC BY-SA 4.0 sheets' : 'Sync open data for location ' . $areaId;
        $commit = jyutdictOpenDataCommit($config, $head, $plan['changes'], $message !== '' ? $message : $label);
        $result['status'] = $commit !== null ? 'committed' : ($plan['changes'] ? 'unchanged' : 'skipped');
        $result['commit'] = $commit;
        if (($commit !== null || $head !== '') && $config['push_remote'] !== '') {
            jyutdictOpenDataRunGit($config, ['push', '--porcelain', '--', $config['push_remote'], 'HEAD:refs/heads/main']);
            $result['pushed'] = true;
        }
        if ($areaId !== null && $plan['locations']) {
            $result += $plan['locations'][0];
        }
        return $result;
    };

    // A dry run reads only committed Git blobs and the database snapshot.
    return $apply ? jyutdictOpenDataWithRepoLock($config, $build) : $build();
}

function jyutdictOpenDataSyncAfterChange(PDO $dbh, int $areaId) {
    try {
        return jyutdictOpenDataSync($dbh, jyutdictOpenDataLoadConfig(), $areaId, true);
    } catch (Throwable $error) {
        error_log('Open-data repo sync failed for area ' . $areaId . ': ' . $error->getMessage());
        return ['status' => 'error', 'error' => 'Open-data sync failed. Retry synchronization for this location.'];
    }
}
