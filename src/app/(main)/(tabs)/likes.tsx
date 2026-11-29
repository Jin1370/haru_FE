import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';
import { useTranslation } from 'react-i18next';
import { PlaylistCard } from '@/components/discover/SwipeCard';
import { PlaylistCarousel, useDeckArea } from '@/components/discover/PlaylistCarousel';
import { CardDeck } from '@/components/discover/CardDeck';
import { computeDiscoverGate, emptyStateNeed, NEED_ROUTE, showLikeGate, showMatchAlert } from '@/components/discover/DiscoverGate';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { useReceivedLikes } from '@/hooks/useReceivedLikes';
import { useAuthStore } from '@/stores/authStore';
import { showAlert } from '@/stores/alertStore';
import { colors, radii } from '@/constants/colors';
import { fonts, fs } from '@/constants/fonts';
import { LockedCard, useCountdown } from '@/components/discover/LockedCard';
import { ApiRequestError } from '@/services/api';
import type { DiscoverCandidate } from '@/types';

// 받은 인사 탭 — 나에게 인사한 사람. 탐색 플레이리스트와 같은 카드 고리로, 옆으로 밀어
// 오가고(카드 아래 이전·다음 버튼도) 위로 밀어 인사 — 매치되면 목록에서 빠진다. 유료화 ON 이면
// 연(공개한) 순서대로 앞에 놓이고 그 뒤에 아직 안 연 사람 전원이 모자이크 카드로 있다. 모자이크
// 맨 앞 카드가 다음 무료 카드 — 시간이 되면 서버가 자동으로 연다(그 카드에만 타이머). 나머지는
// 별사탕으로 연다. 탭에 들어오면 방금 무료로 열린 카드, 없으면 첫 모자이크 카드에서 시작한다.
export default function LikesScreen() {
  const { t } = useTranslation();
  const profile = useAuthStore((s) => s.profile);
  const gate = computeDiscoverGate(profile);
  const need = emptyStateNeed(gate);
  const {
    candidates: serverCards,
    loading,
    error,
    loadCandidates,
    syncQuota,
    request,
    reveal,
    removeCandidate,
    starsTotal,
    nextFreeRevealAt,
  } = useReceivedLikes();
  const [pos, setPos] = useState(0);

  // 다음 무료 카드 시각이 지나면 목록·별사탕을 다시 받는다.
  // 타이머 카드를 보며 기다렸는데 그사이 그 사람이 사라졌고 대신 열 카드도 없으면, 카드만 말없이
  // 빠지지 않게 알린다 (무료 카드는 남아 다음 인사가 오면 열린다). 열 카드가 있었으면 아래
  // just_revealed 효과가 freeSwitched 로 알린다.
  const handleRefresh = useCallback(async () => {
    const watching = candidatesRef.current.find((c) => c.id === viewingId.current);
    const [list] = await Promise.all([loadCandidates(), syncQuota()]);
    if (
      focusedRef.current &&
      watching?.free_next &&
      list &&
      !list.some((c) => c.id === watching.id || c.just_revealed)
    ) {
      showAlert({ variant: 'info', title: t('common.notice'), message: t('likes.freeKept') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadCandidates, syncQuota, t]);

  // 탭 focus 마다 refetch — 다른 탭에 머무는 사이 새 인사가 왔을 수 있다. 다 받으면 서버
  // 순서(연 카드 앞, 모자이크 뒤)로 다시 정리하고 시작 위치를 정한다: 방금 무료로 열린 카드 →
  // 첫 모자이크 카드 → 첫 카드.
  // 탭에 머무는 동안에는 보이던 순서를 유지한다 — 별사탕으로 연 카드가 그 자리에서 모자이크만
  // 벗겨지고, 양옆 카드와 번호가 갑자기 바뀌지 않게. 새로 온 카드는 뒤에 붙고 사라진 카드는 빠진다.
  const [epoch, setEpoch] = useState(0);
  const focusedRef = useRef(false);
  const focusLoadingRef = useRef(false);
  const order = useRef<{ epoch: number; ids: string[] }>({ epoch: -1, ids: [] });
  const candidates = useMemo(() => {
    const byId = new Map(serverCards.map((c) => [c.id, c]));
    let ids = serverCards.map((c) => c.id);
    if (order.current.epoch === epoch) {
      const kept = order.current.ids.filter((id) => byId.has(id));
      ids = [...kept, ...ids.filter((id) => !kept.includes(id))];
    }
    order.current = { epoch, ids };
    return ids.map((id) => byId.get(id)!);
  }, [serverCards, epoch]);
  const candidatesRef = useRef<DiscoverCandidate[]>([]);
  candidatesRef.current = candidates;

  // 서버는 무료 카드를 연 그 한 번의 응답에만 just_revealed 를 붙인다. 그 응답은 탭에 들어올 때의
  // 중복 요청(SWR 첫 로드 + focus) 중 하나일 수도, 다른 탭에 있는 동안 무료 타이머가 끝나 받은
  // 배경 응답일 수도 있다 — 받은 순간 기억해 두고 다음 시작 위치를 정할 때 쓴다.
  // 응답이 새로 왔을 때 한 번만 읽는다 — 그리기마다 읽으면 이미 New! 를 보여 주고 지운 뒤에도
  // 같은 응답에서 다시 기억해, 다음에 탭에 들어올 때 그 카드에 New! 가 또 붙는다.
  const freshId = useRef<string | null>(null);
  const readResponse = useRef<DiscoverCandidate[] | null>(null);
  if (serverCards !== readResponse.current) {
    readResponse.current = serverCards;
    const justRevealedInResponse = serverCards.find((c) => c.just_revealed)?.id;
    if (justRevealedInResponse) freshId.current = justRevealedInResponse;
  }

  // 무료로 막 열려 처음 보는 카드 — "New!" 배지. 다른 카드로 넘기거나 탭을 나가면 사라진다.
  const [newId, setNewId] = useState<string | null>(null);

  // 받은 인사 알림으로 들어왔다 (?focus=latest) — 다음 시작 위치를 가장 최근에 인사한 사람으로.
  // 이미 이 탭을 보고 있었으면 focus 가 다시 오지 않으니 여기서 새로 받는다.
  const { focus } = useLocalSearchParams<{ focus?: string }>();
  const wantLatest = useRef(false);
  // 알림으로 들어왔으면 새 목록을 받을 때까지 카드 대신 로딩 — 받아 둔 목록의 다른 카드가 보였다가
  // 가장 최근 인사 카드로 옮겨 가지 않게.
  const [holdForLatest, setHoldForLatest] = useState(false);
  useEffect(() => {
    if (focus !== 'latest') return;
    wantLatest.current = true;
    setHoldForLatest(true);
    router.setParams({ focus: undefined });
    if (focusedRef.current && !focusLoadingRef.current) {
      focusLoadingRef.current = true;
      loadCandidates().finally(() => {
        focusLoadingRef.current = false;
        setEpoch((e) => e + 1);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  // 시작 위치: (알림으로 들어왔으면) 가장 최근 인사 → 방금 무료로 열린 카드 → 첫 모자이크 카드 → 마지막 카드.
  const startIndex = (list: DiscoverCandidate[]) => {
    const latest = wantLatest.current ? list.findIndex((c) => c.latest_like) : -1;
    if (latest >= 0) {
      setNewId(list[latest].id);
      return latest;
    }
    const fresh = freshId.current ? list.findIndex((c) => c.id === freshId.current) : -1;
    if (fresh >= 0) setNewId(list[fresh].id);
    if (fresh >= 0) return fresh;
    const locked = list.findIndex((c) => c.locked);
    return locked >= 0 ? locked : list.length - 1;
  };

  // 들어오는 순간 받아 둔 목록으로 시작 위치를 잡는다 — 새 목록을 받는 동안 떠날 때 보던 카드가
  // 보이지 않게. 무료로 열리는 카드는 맨 앞 모자이크 카드이고, 열리면 연 카드 묶음 맨 끝(같은
  // 자리)으로 가므로 새 목록이 와도 위치가 그대로다(그 자리에서 모자이크만 벗겨진다).
  useFocusEffect(
    useCallback(() => {
      if (candidatesRef.current.length > 0) setPos(startIndex(candidatesRef.current));
      focusedRef.current = true;
      focusLoadingRef.current = true;
      loadCandidates().finally(() => {
        focusLoadingRef.current = false;
        setEpoch((e) => e + 1);
      });
      return () => {
        focusedRef.current = false;
        setNewId(null);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loadCandidates]),
  );

  // 이 탭을 보는 중에 인사 알림이 오면 목록을 다시 받는다 — 알림만 오고 카드가 안 보이면 어색하다.
  // 새 카드는 보던 순서 뒤에 붙고(epoch 그대로), 보던 카드에 머문다. 알림을 꺼 둔 사람은 다음
  // 진입 때 보인다.
  useEffect(() => {
    const sub = Notifications.addNotificationReceivedListener((n) => {
      const data = n.request.content.data as { type?: string } | undefined;
      if (data?.type !== 'like' || !focusedRef.current || focusLoadingRef.current) return;
      loadCandidates();
    });
    return () => sub.remove();
  }, [loadCandidates]);

  // 들어올 때 목록이 비어 있었으면(앱을 켠 뒤 처음) 첫 목록(미리 받아 둔 응답)이 오는 순간 시작
  // 위치를 잡는다 — 새 목록을 다 받을 때(epoch)까지 기다리면 그동안 첫 카드가 보였다가 옮겨 간다.
  const hadCards = useRef(false);
  useEffect(() => {
    if (candidates.length > 0 && !hadCards.current && focusLoadingRef.current) {
      setPos(startIndex(candidates));
    }
    hadCards.current = candidates.length > 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates]);

  useEffect(() => {
    // 처음 그릴 때(epoch 0)는 아직 새 목록을 받기 전이다.
    if (epoch > 0) setHoldForLatest(false);
    if (candidates.length === 0) return;
    setPos(startIndex(candidates));
    freshId.current = null;
    wantLatest.current = false;
    // 시작 위치는 다시 정리할 때(epoch)만 정한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epoch]);
  useEffect(() => {
    // 마지막 카드가 빠지면 첫 카드로 — 카드는 순환하므로 마지막의 다음은 첫 카드다.
    if (pos > candidates.length - 1) setPos(0);
  }, [candidates.length, pos]);

  // 탭에 머무는 동안 목록이 바뀌어도(앞쪽 카드가 빠짐 등) 보던 카드에 그대로 머문다 — 위치를
  // 번호로만 들고 있으면 앞 카드가 빠질 때 다음 사람이 화면 가운데로 온다. 다시 정리할 때
  // (epoch)는 위 시작 위치 규칙이 정한다.
  const viewingId = useRef<string | undefined>(undefined);
  const lastEpoch = useRef(epoch);
  useEffect(() => {
    if (lastEpoch.current !== epoch) {
      lastEpoch.current = epoch;
      return;
    }
    const id = viewingId.current;
    const at = id ? candidates.findIndex((c) => c.id === id) : -1;
    if (at >= 0 && at !== pos) setPos(at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates]);
  useEffect(() => {
    viewingId.current = candidates[pos]?.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos]);

  const current = candidates[pos];
  // New! 는 그 카드를 한 번 본 뒤 다른 카드로 넘어갈 때 사라진다 — 다른 카드를 보는 중에
  // 타이머가 끝나 열린 카드는 아직 안 봤으니, 사용자가 넘어가 볼 때까지 배지를 남긴다.
  const newSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!newId || !current) return;
    if (current.id === newId) newSeen.current = newId;
    else if (newSeen.current === newId) setNewId(null);
  }, [current, newId]);

  // 위로 밀어 인사하는 법을 기기마다 한 번만 안내한다 — 열린 카드가 처음 앞에 왔을 때.
  // 본 기록은 토큰 저장에 쓰는 SecureStore 재사용 (탐색 플레이리스트 안내와 같은 패턴).
  const hinted = useRef(false);
  useEffect(() => {
    if (hinted.current || !current || current.locked) return;
    hinted.current = true;
    SecureStore.getItemAsync(LIKES_SWIPE_HINT_KEY)
      .then((seen) => {
        if (seen) return;
        showAlert({ variant: 'info', title: t('discover.playlist.swipeHintTitle'), message: t('likes.swipeHint') });
        SecureStore.setItemAsync(LIKES_SWIPE_HINT_KEY, '1').catch(() => {});
      })
      .catch(() => {});
  }, [current, t]);

  // 서버가 무료 카드를 막 열었으면 다음 무료 시각이 바뀌었다 — 타이머용으로 다시 받는다.
  // 탭을 보고 있는 중에 타이머가 끝나 열린 경우엔 그 카드에 New! 를 붙이고, 타이머 카드를
  // 보고 있었으면(그 카드가 열렸거나, 그사이 사라져 다른 카드가 열림) 열린 카드로 옮긴다.
  // 탭에 들어올 때 열린 경우는 위 시작 위치(epoch)가 처리한다.
  const justRevealedId = candidates.find((c) => c.just_revealed)?.id;
  useEffect(() => {
    if (!justRevealedId) return;
    syncQuota();
    if (!focusedRef.current || focusLoadingRef.current) return;
    const at = candidates.findIndex((c) => c.id === justRevealedId);
    if (at < 0) return;
    freshId.current = null;
    setNewId(justRevealedId);
    const prev = prevCurrentRef.current;
    if (!prev || prev.free_next || !candidates.some((c) => c.id === prev.id)) setPos(at);
    // 타이머를 지켜보던 카드가 그사이 사라져 다른 사람이 열렸다 — 모자이크 너머 사진 형태가 달라
    // 눈치챌 수 있으니 이유를 짧게 알린다 (탈퇴·정지·차단 같은 사유는 말하지 않는다).
    if (prev?.free_next && prev.id !== justRevealedId) {
      showAlert({ variant: 'info', title: t('common.notice'), message: t('likes.freeSwitched') });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [justRevealedId]);
  // 위 효과가 "타이머가 끝나기 직전에 보던 카드" 를 알 수 있게 — 효과 순서상 이전 화면 값이 남아 있다.
  const prevCurrentRef = useRef<DiscoverCandidate | undefined>(undefined);
  useEffect(() => {
    prevCurrentRef.current = current;
  });

  // 모자이크 카드 공개 — 확인 후 별사탕 2개. 별사탕이 모자라면 사용하기가 충전 화면으로 보낸다.
  // 공개 중인 카드 — 버튼 대신 카드 위에 스피너를 띄운다.
  const [revealingId, setRevealingId] = useState<string | null>(null);
  // 확인 창이 떠 있거나 공개 요청 중이면 공개 버튼을 다시 받지 않는다. 화면 상태는 다음 그리기에야
  // 바뀌어, 빠르게 두 번 누르면 확인 창이 두 개 쌓였다 (바로 바뀌는 ref 로 막는다).
  const revealBusy = useRef(false);
  const runReveal = async (likerId: string) => {
    setRevealingId(likerId);
    try {
      if (!(await reveal(likerId))) {
        showAlert({ variant: 'info', title: t('likes.gone.title'), message: t('likes.gone.noCharge') });
      }
    } catch (e) {
      const code = e instanceof ApiRequestError ? e.code : undefined;
      // card_changed = 보던 목록이 낡아 그 카드를 열 수 없다 (예: 그사이 탐색 플레이리스트에 들어감).
      // 목록을 다시 받아 카드를 정리하고, 차감되지 않았다는 것만 알린다 (이유는 말하지 않는다).
      if (code === 'card_changed') {
        loadCandidates();
        showAlert({ variant: 'info', title: t('common.notice'), message: t('likes.gone.noCharge') });
        return;
      }
      showAlert(
        code === 'insufficient_stars'
          ? { variant: 'info', title: t('stars.insufficient') }
          : { variant: 'info', title: t('common.error'), message: t('common.tryAgainLater') },
      );
    } finally {
      revealBusy.current = false;
      setRevealingId(null);
    }
  };

  const onReveal = (likerId: string) => {
    if (revealBusy.current) return;
    revealBusy.current = true;
    showAlert({
      variant: 'confirm',
      title: t('likes.locked.confirmPaid'),
      starCost: 2,
      cancelText: t('common.cancel'),
      confirmText: t('stars.useConfirm'),
      onCancel: () => {
        revealBusy.current = false;
      },
      onConfirm: () => {
        if (starsTotal < 2) {
          revealBusy.current = false;
          router.push('/(main)/settings/stars');
        } else runReveal(likerId);
      },
    });
  };

  const [sending, setSending] = useState(false);
  // 위로 밀면 카드가 날아가 사라진다 — 보내지 않았거나 실패하면 false 로 카드를 되돌린다.
  // 화면 상태(sending)는 다음 그리기에야 바뀌어, 거의 동시에 두 번 불리면 둘 다 통과한다 — 바로 바뀌는 ref 로 막는다.
  const sendingRef = useRef(false);
  const onRequest = async (): Promise<boolean> => {
    if (!current || current.locked || sendingRef.current) return false;
    // 미등록 사용자의 신청은 상대 피드에 안 보여 매치가 안 된다 — 등록을 유도한다.
    if (gate.gated) {
      showLikeGate(gate, t);
      return false;
    }
    sendingRef.current = true;
    setSending(true);
    try {
      const res = await request(current.id);
      // 상대가 그사이 탈퇴·정지·차단됐다. 사유를 말하지 않는다 — 차단·정지가 드러나면 안
      // 된다. 별사탕으로 공개한 카드였으면 서버가 공개에 쓴 별사탕을, 무료 카드였으면 무료 카드를
      // 돌려준다 (다음 카드가 무료로 열리고 New! 가 붙는다).
      if (res.skipped) {
        showAlert({
          variant: 'info',
          title: t('likes.gone.title'),
          message: res.refunded_stars
            ? t('likes.gone.refunded', { count: res.refunded_stars })
            : res.free_opened
              ? t('likes.gone.freeRestored')
              : t('likes.gone.next'),
        });
        return true;
      }
      if (res.match) showMatchAlert(t, res.match.id);
      return true;
    } catch (e) {
      loadCandidates();
      // 409 = 이미 인사함 (다른 기기 등). 다시 받은 목록에서 빠진다 — 오류가 아니다.
      if (e instanceof ApiRequestError && e.status === 409) return true;
      showAlert({ variant: 'info', title: t('common.error'), message: t('common.tryAgainLater') });
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const [retrying, setRetrying] = useState(false);
  const onRetry = async () => {
    setRetrying(true);
    try {
      await loadCandidates();
    } finally {
      setRetrying(false);
    }
  };

  // 탐색 플레이리스트와 같은 카드 고리 — 옆으로 밀어 넘기고(끝에서 처음으로 이어진다), 위로 밀어
  // 인사 (모자이크 카드는 인사 못 한다). 카드 아래에 몇 번째인지.
  const cardWidth = useWindowDimensions().width - 72;
  const deck = useDeckArea();

  return (
    <View ref={deck.ref} collapsable={false} style={styles.deck} onLayout={deck.onLayout}>
      <CardDeck
        // 오류 중엔 자동 재시도(SWR errorRetry)가 로딩 화면을 띄우지 않게 한다 —
        // 띄우면 오류 화면 ↔ "불러오는 중..." 이 수 초마다 번갈아 깜빡이고 재시도
        // 버튼이 누르는 순간 사라진다. 사용자가 버튼을 누른 경우(retrying)만 로딩을 보여준다.
        loading={(loading && candidates.length === 0 && !error) || retrying || holdForLatest}
      >
        {current ? (
          <View style={{ paddingBottom: deck.navOverlap, opacity: deck.measured ? 1 : 0 }}>
            <PlaylistCarousel
              cards={candidates}
              pos={pos}
              onSettle={setPos}
              cardWidth={cardWidth}
              // 순환하지 않는 줄 — 양 끝에서 멈춘다.
              loop={false}
              showPosition
              onSwipeUp={onRequest}
              swipeUpLabel={t('discover.playlist.request')}
              canSwipeUp={(card) => !card.locked}
              compactHint
              flyAway
              // "New!" 배지는 화살표·번호처럼 다른 카드로 80% 넘어가는 순간 사라진다.
              onLiveChange={(i) => {
                if (newId && newSeen.current === newId && candidates[i]?.id !== newId) setNewId(null);
              }}
              areaHeight={deck.areaHeight}
              renderCard={(card, active, step) =>
                card.locked ? (
                  <LockedCard candidate={card} width={cardWidth} coverRatio={LIKES_COVER_RATIO}>
                    {revealingId === card.id ? (
                      <ActivityIndicator size="large" color={colors.white} />
                    ) : (
                      <RevealPanel
                        nextFreeRevealAt={card.free_next ? nextFreeRevealAt : null}
                        disabled={revealingId !== null}
                        onReveal={() => onReveal(card.id)}
                        onFreeAgain={handleRefresh}
                      />
                    )}
                  </LockedCard>
                ) : (
                  <PlaylistCard
                    candidate={card}
                    width={cardWidth}
                    active={active}
                    // 양 끝이 있는 줄이라 첫 카드는 이전, 마지막 카드는 다음 버튼이 꺼진다.
                    canPrev={candidates.indexOf(card) > 0}
                    canNext={candidates.indexOf(card) < candidates.length - 1}
                    onPrev={() => step(-1)}
                    onNext={() => step(1)}
                    onReported={() => removeCandidate(card.id)}
                    requested={false}
                    coverRatio={LIKES_COVER_RATIO}
                    isNew={card.id === newId}
                  />
                )
              }
            />
          </View>
        ) : error ? (
          // 로드 실패 — "받은 좋아요 0개" 와 구분.
          <EmptyState
            iconName="cloud-offline-outline"
            title={t('common.loadFailed')}
            subtitle={t('common.tryAgainLater')}
            ctaLabel={t('common.retry')}
            onCtaPress={onRetry}
          />
        ) : (
          // 받은 좋아요 0개 — 목소리·한마디가 없으면 인사를 받을 수 없어(탐색 미노출) 등록으로, 아니면 탐색으로 유도.
          <EmptyState
            mdiIcon="hand-wave-outline"
            title={t('likes.empty.title')}
            subtitle={need ? t(need === 'voice' ? 'likes.empty.needVoice' : 'likes.empty.needBio') : undefined}
            ctaLabel={need ? t(need === 'voice' ? 'discover.lockedGoVoice' : 'discover.lockedGoBio') : t('likes.empty.cta')}
            onCtaPress={() => router.push(need ? NEED_ROUTE[need] : '/(main)/(tabs)/discover')}
          />
        )}
      </CardDeck>
    </View>
  );
}

const LIKES_SWIPE_HINT_KEY = 'haru_likes_swipe_hint_v1';

// 아래 탭 바만큼 세로 공간이 좁아 사진을 조금 줄여 카드를 낮춘다 (위쪽 화살표 자리 확보).
const LIKES_COVER_RATIO = 0.8;

// 모자이크 카드 위 별사탕 공개 버튼. 다음 무료 카드에는 무료 오픈까지 타이머도 — 끝나면 목록을
// 다시 읽어 서버가 그 카드를 연다.
function RevealPanel({
  nextFreeRevealAt,
  disabled,
  onReveal,
  onFreeAgain,
}: {
  nextFreeRevealAt: string | null;
  disabled: boolean;
  onReveal: () => void;
  onFreeAgain: () => void;
}) {
  const { t } = useTranslation();
  const target = nextFreeRevealAt ? new Date(nextFreeRevealAt).getTime() : null;
  const left = useCountdown(target, onFreeAgain);
  return (
    <>
      {target ? <Text style={styles.lockedTimer}>{t('likes.locked.nextFree', { time: left })}</Text> : null}
      <Button
        title={t('likes.locked.paidReveal')}
        onPress={onReveal}
        disabled={disabled}
        style={styles.lockedBtn}
      />
    </>
  );
}

const styles = StyleSheet.create({
  lockedTimer: {
    fontSize: fs(14),
    fontFamily: fonts.medium,
    color: colors.white,
    opacity: 0.85,
    textAlign: 'center',
  },
  lockedBtn: {
    marginTop: 8,
    borderRadius: radii.pill,
  },
  deck: {
    flex: 1,
  },
});
