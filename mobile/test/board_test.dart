import 'dart:async';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/board.dart';
import 'package:dsh_bots/core/models.dart';
import 'package:dsh_bots/core/tasks.dart';
import 'package:dsh_bots/core/timeline.dart';
import 'package:dsh_bots/state/board_state.dart';
import 'package:dsh_bots/state/chat_state.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/ui/card_page.dart';
import 'package:dsh_bots/ui/chat_widgets.dart';
import 'package:dsh_bots/ui/task_page.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

final t0 = DateTime(2026, 12, 3, 10).millisecondsSinceEpoch; // a Thursday
const hour = 3600 * 1000;

Map<String, Object?> card(String id, String status, {String title = '', String ref = '', String projectId = '', int at = 0, Map<String, Object?> extra = const {}}) => {
      'id': id,
      'title': title.isEmpty ? 'Card $id' : title,
      'status': status,
      if (ref.isNotEmpty) 'ref': ref,
      if (projectId.isNotEmpty) 'projectId': projectId,
      'done': 0,
      'total': 0,
      'bots': ['b1'],
      'createdAt': at == 0 ? t0 : at,
      'updatedAt': at == 0 ? t0 : at,
      ...extra,
    };

/// A board: one card in each column, one dropped, one under no project; and the projects.
Map<String, Object?> sampleNeeds() => {
      'items': [
        card('ntodo0001', 'todo', title: 'Write the launch post', ref: 'OPC-3', projectId: 'pj1', extra: {
          'after': [
            {'id': 'nwork0001', 'title': 'Ship the site', 'status': 'working', 'ref': 'OPC-2'},
          ],
        }),
        card('nwork0001', 'working', title: 'Ship the site', ref: 'OPC-2', projectId: 'pj1', at: t0 + hour, extra: {
          'done': 1,
          'total': 3,
          'latest': {'status': 'progress', 'at': t0 + hour, 'botId': 'b2', 'ticket': 'tk1', 'preview': 'Deploying now'},
        }),
        card('nwait0001', 'waiting', title: 'Pick a domain', at: t0 + 2 * hour, extra: {
          'waiting': ['tk2'],
          'latest': {'status': 'question', 'at': t0 + 2 * hour, 'botId': 'b2', 'ticket': 'tk2', 'preview': 'Which domain do you like?'},
        }),
        card('nfail0001', 'failed', title: 'Renew the certificate', at: t0 + 3 * hour),
        card('ndone0001', 'done', title: 'Logo', ref: 'OPC-1', projectId: 'pj1', extra: {'endedAt': t0 + 4 * hour}),
        card('nstop0001', 'stopped', title: 'Old idea'),
      ],
      'next_offset': null,
    };

Map<String, Object?> sampleProjects() => {
      'items': [
        {'id': 'pj1', 'key': 'OPC', 'name': 'One-person company', 'brief': 'The company', 'dir': '/work/opc', 'next': 4, 'counts': {'todo': 1}},
      ],
    };

Map<String, Object?> sampleCard() => {
      ...card('nwork0001', 'working', title: 'Ship the site', ref: 'OPC-2', projectId: 'pj1', extra: {'done': 1, 'total': 3, 'via': 'board'}),
      'description': 'Put it on **Vercel**.',
      'asks': [
        {'at': t0, 'text': 'Ship the site\n\nPut it on Vercel.', 'via': 'board'},
        {'at': t0 + hour, 'text': 'Also add a sitemap'},
      ],
      'results': [
        {'at': t0 + 2 * hour, 'botId': 'b2', 'ticket': 'tk1', 'text': 'Staging is up.'},
      ],
      'tickets': [
        {'id': 'tk1', 'title': 'Deploy the site', 'botId': 'b2', 'stage': 'working', 'requester': {'kind': 'user'}, 'createdAt': t0, 'updatedAt': t0 + hour},
      ],
    };

void main() {
  group('cards', () {
    test('rows, their columns and the dropped ones apart, newest change first', () {
      final page = NeedsPage.parse(sampleNeeds())!;
      final cols = boardColumns(page.items);
      expect(cols.columns[BoardColumn.todo]!.map((r) => r.id), ['ntodo0001']);
      expect(cols.columns[BoardColumn.working]!.map((r) => r.id), ['nwork0001']);
      expect(cols.columns[BoardColumn.needs]!.map((r) => r.id), ['nfail0001', 'nwait0001'], reason: 'a question and a card not done wait for you');
      expect(cols.columns[BoardColumn.done]!.map((r) => r.id), ['ndone0001']);
      expect(cols.stopped.map((r) => r.id), ['nstop0001']);
      final todo = page.items.first;
      expect((todo.startable, todo.open, todo.after.single.ref), (true, false, 'OPC-2'));
      expect(page.items[1].latest?.preview, 'Deploying now');
      expect(NeedsPage.parse({'oops': 1}), isNull);
    });

    test('Done and the dropped cards: the last to finish first, whatever changed after; the other columns newest change first', () {
      final page = NeedsPage.parse({
        'items': [
          // Done first, its tasks archived (or renamed) since: the latest change, still the last to show.
          card('ndoneold1', 'done', at: t0 + 9 * hour, extra: {'endedAt': t0 + hour, 'finishedAt': t0 + hour}),
          card('ndonenew1', 'done', at: t0 + 3 * hour, extra: {'endedAt': t0 + 3 * hour, 'finishedAt': t0 + 3 * hour}),
          // Marked done with no task: when it was.
          card('ndonetold', 'done', at: t0 + 8 * hour, extra: {'finishedAt': t0 + 2 * hour}),
          // From an older Bots: when its tasks ended, else its last change.
          card('ndoneolde', 'done', at: t0 + 7 * hour, extra: {'endedAt': t0 + 30 * 60 * 1000}),
          card('ndonelast', 'done', at: t0 + 4 * hour),
          card('nstopold1', 'stopped', at: t0 + 9 * hour, extra: {'finishedAt': t0 + hour}),
          card('nstopnew1', 'stopped', at: t0 + 2 * hour, extra: {'finishedAt': t0 + 2 * hour}),
          card('nworkold1', 'working', at: t0 + hour),
          card('nworknew1', 'working', at: t0 + 2 * hour),
        ],
        'next_offset': null,
      })!;
      final cols = boardColumns(page.items);
      expect(cols.columns[BoardColumn.done]!.map((r) => r.id), ['ndonelast', 'ndonenew1', 'ndonetold', 'ndoneold1', 'ndoneolde']);
      expect(cols.stopped.map((r) => r.id), ['nstopnew1', 'nstopold1']);
      expect(cols.columns[BoardColumn.working]!.map((r) => r.id), ['nworknew1', 'nworkold1']);
      expect(([...page.items]..sort(byFinished)).first.id, 'ndonelast', reason: 'Archived lists them the same way');
    });

    test('To review: columns, finishedAt order, older Bots fallback, weekOf and BotsState.withLive', () {
      final page = NeedsPage.parse({
        'items': [
          card('nrevold', 'done', at: t0 + 9 * hour, extra: {'review': true, 'completion': 1, 'finishedAt': t0 + hour}),
          card('nrevnew', 'done', at: t0 + 3 * hour, extra: {'review': true, 'completion': 2, 'finishedAt': t0 + 4 * hour}),
          // Older Bots omits review and completion: still goes to Done.
          card('noldbot', 'done', at: t0 + 5 * hour, extra: {'endedAt': t0 + 5 * hour}),
          // Invalid completion is ignored as 0.
          card('nrevbad', 'done', at: t0 + 2 * hour, extra: {'review': true, 'completion': -3, 'finishedAt': t0 + 2 * hour}),
        ],
        'next_offset': null,
      })!;
      expect(page.items[0].review, isTrue);
      expect(page.items[0].completion, 1);
      expect(page.items[1].completion, 2);
      expect(page.items[2].review, isFalse);
      expect(page.items[2].completion, 0);
      expect(page.items[3].completion, 0);

      final cols = boardColumns(page.items);
      expect(cols.columns[BoardColumn.review]!.map((r) => r.id), ['nrevnew', 'nrevbad', 'nrevold'], reason: 'sorted by finishedAt newest first, ignoring later updatedAt');
      expect(cols.columns[BoardColumn.done]!.map((r) => r.id), ['noldbot'], reason: 'older Bots without review stays in Done');
      expect(weekOf(page.items, now: DateTime.fromMillisecondsSinceEpoch(t0 + 10 * hour)).done, 4, reason: 'review cards still count as done');

      final state = BotsState.parse({
        ...sampleState(),
        'needs': {'waiting': 1, 'working': 2, 'review': 3},
      });
      expect(state.needsReview, 3);
      expect(state.waiting, 3, reason: 'waiting count does not include needs.review');
      final withLive = state.withLive(const LiveSnapshot(bots: {'b1': LiveBot(status: 'running')}, tasks: {}, at: 99));
      expect(withLive.needsReview, 3, reason: 'withLive preserves needsReview');

      final older = BotsState.parse(sampleState());
      expect(older.needsReview, 0, reason: 'older Bots without needs.review reads as 0');
    });

    test('a card view: its words after the card itself, what waits, what was delivered, its tasks', () {
      final v = NeedView.parse(sampleCard())!;
      expect(v.yourWords.map((a) => a.text), ['Also add a sitemap'], reason: 'a card filed on the board starts with its own text');
      // Merged: the other card's words come first in time; this card's own still are the ones left out.
      final merged = NeedView.parse({
        ...sampleCard(),
        'asks': [
          {'at': t0 - hour, 'text': 'Buy the domain', 'via': 'board', 'from': 'nother0001'},
          {'at': t0, 'text': 'Ship the site\n\nPut it on Vercel.', 'via': 'board'},
        ],
      })!;
      expect(merged.yourWords.map((a) => a.text), ['Buy the domain']);
      expect(v.results.single.text, 'Staging is up.');
      expect(v.tickets.single.id, 'tk1');
      expect(v.description, contains('Vercel'));
      expect(v.asking, isNull);
      final waiting = NeedView.parse({...card('n', 'waiting', extra: {'waiting': ['tk2'], 'latest': {'status': 'question', 'ticket': 'tk2', 'botId': 'b2', 'preview': 'Which?'}})})!;
      expect(waiting.asking?.ticket, 'tk2');
    });

    test('a card a hook filed reads like one filed on the board, and what the script added keeps its source', () {
      final v = NeedView.parse({
        ...card('nhook0001', 'working', title: 'Build failed', extra: {'via': 'hook', 'who': 'CI'}),
        'asks': [
          {'at': t0, 'text': 'Build failed\n\nmain is red', 'via': 'hook', 'who': 'CI'},
          {'at': t0 + hour, 'text': 'Still red after a rerun', 'via': 'hook', 'who': 'CI'},
        ],
      })!;
      expect((v.row.filed, v.row.via, v.row.who), (true, 'hook', 'CI'));
      expect(v.yourWords.map((a) => (a.text, a.via, a.who)), [('Still red after a rerun', 'hook', 'CI')]);
    });

    test('what a card may wait for: not itself, not dropped, not waited for already', () {
      final rows = NeedsPage.parse(sampleNeeds())!.items;
      expect(waitable(rows, 'ntodo0001', ['nwork0001']).map((r) => r.id), isNot(anyOf(contains('ntodo0001'), contains('nstop0001'), contains('nwork0001'))));
    });

    test('periods as the panel counts them; the filter as a path', () {
      final now = DateTime(2026, 12, 3, 15); // Thursday
      expect(periodRange(BoardPeriod.today, now: now), (DateTime(2026, 12, 3).millisecondsSinceEpoch, DateTime(2026, 12, 4).millisecondsSinceEpoch));
      expect(periodRange(BoardPeriod.week, now: now).$1, DateTime(2026, 11, 30).millisecondsSinceEpoch, reason: 'a week starts on Monday');
      expect(periodRange(BoardPeriod.lastMonth, now: now), (DateTime(2026, 11, 1).millisecondsSinceEpoch, DateTime(2026, 12, 1).millisecondsSinceEpoch));
      expect(periodRange(BoardPeriod.custom, customFrom: DateTime(2026, 12, 5), customTo: DateTime(2026, 12, 1)), (DateTime(2026, 12, 1).millisecondsSinceEpoch, DateTime(2026, 12, 6).millisecondsSinceEpoch), reason: 'the wrong way round, swapped; the last day whole');
      expect(const BoardFilter().path, 'needs?limit=300');
      expect(const BoardFilter(q: 'site map', archived: true).path, 'needs?limit=300&q=site+map&archived=1');
      final rows = NeedsPage.parse(sampleNeeds())!.items;
      expect(rows.where(const BoardFilter(project: 'none').shows).every((r) => r.ref.isEmpty), isTrue);
      expect(rows.where(const BoardFilter(project: 'pj1').shows).length, 3);
    });

    test('tasks group as the panel\'s Tasks page has them', () {
      TicketRow row(String stage, {bool asking = false}) => TicketRow.parse({'id': 't', 'stage': stage, 'asking': asking})!;
      expect(taskGroupOf(row('question')), TaskGroup.needs);
      expect(taskGroupOf(row('working', asking: true)), TaskGroup.needs);
      expect(taskGroupOf(row('stalled')), TaskGroup.needs);
      expect(taskGroupOf(row('queued')), TaskGroup.progress);
      expect(taskGroupOf(row('stopped')), TaskGroup.done);
      expect(taskGroupOf(TicketRow.parse({'id': 't', 'stage': 'failed', 'triage': true})!), TaskGroup.progress, reason: 'the bot that asked deals with it first');
      expect(taskGroupOf(TicketRow.parse({'id': 't', 'stage': 'failed', 'moot': true})!), TaskGroup.done, reason: 'what it was for is over');
    });

    test('a task view: its card, its relations, its usage from the runs when the Host gives no total', () {
      final v = TicketView.parse({
        'id': 'tk1',
        'stage': 'done',
        'parentId': 'tk0',
        'children': ['tk2', {'id': 'tk3'}],
        'need': {'id': 'nwork0001', 'title': 'Ship the site', 'ref': 'OPC-2'},
        'runs': [
          {'id': 'r1', 'tokens': 1200, 'calls': 3, 'cost': {'USD': 0.01}},
          {'id': 'r2', 'tokens': 800, 'calls': 2, 'cost': {'USD': 0.02}},
        ],
        'origin': {'via': 'telegram'},
      })!;
      expect((v.parentId, v.need?.ref, v.via), ('tk0', 'OPC-2', 'telegram'));
      expect(v.children, ['tk2', 'tk3']);
      expect((v.usage.tokens, v.usage.calls), (2000, 5));
      expect(v.usage.cost['USD'], closeTo(0.03, 1e-9));
    });
  });

  group('the board', () {
    Future<FakeApi> board(WidgetTester tester) async {
      final api = await openApp(tester);
      api.gets['needs'] = sampleNeeds;
      api.gets['projects'] = sampleProjects;
      api.gets['needs/nwork0001'] = sampleCard;
      api.gets['tickets/tk1'] = () => {'id': 'tk1', 'title': 'Deploy the site', 'botId': 'b2', 'stage': 'working', 'need': {'id': 'nwork0001', 'title': 'Ship the site', 'ref': 'OPC-2'}};
      await tester.tap(find.text('Board'));
      await settle(tester);
      return api;
    }

    testWidgets('columns with their counts; a card says how far it got; project chips filter', (tester) async {
      final api = await board(tester);
      expect(api.calls, contains('needs?limit=300'));
      expect(find.text('Ship the site'), findsOneWidget, reason: 'In progress first');
      expect(find.text('1/3 done'), findsOneWidget);
      expect(find.text('Deploying now'), findsOneWidget);
      // The test font is wider than the row: tap the chip's start.
      final opc = find.text('OPC · One-person company  3');
      await tester.ensureVisible(opc);
      await tester.tapAt(tester.getTopLeft(opc) + const Offset(12, 6));
      await settle(tester);
      // Waiting for you: the question and the card that did not get done.
      final waitingTab = find.descendant(of: find.byType(TabBar), matching: find.text('Waiting for you'));
      await tester.ensureVisible(waitingTab); // past the phone's edge, as on a phone
      await tester.tap(waitingTab);
      await settle(tester);
      expect(find.text('Pick a domain'), findsNothing, reason: 'filtered to OPC');
      await tester.dragUntilVisible(find.text('All  6'), find.byType(ListView).first, const Offset(200, 0));
      await tester.tap(find.text('All  6'));
      await settle(tester);
      expect(find.text('Pick a domain'), findsOneWidget);
      expect(find.text('Renew the certificate'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a long press starts a card in To do, as dragging it does in the panel', (tester) async {
      final api = await board(tester);
      await tester.tap(find.descendant(of: find.byType(TabBar), matching: find.text('To do')));
      await settle(tester);
      expect(find.text('After OPC-2'), findsOneWidget);
      await tester.longPress(find.text('Write the launch post'));
      await settle(tester);
      await tester.tap(find.text('Start'));
      await settle(tester);
      expect(api.posts.last.$1, 'needs/ntodo0001/start');
      expect(find.text('Started.'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card: its words, what was delivered, its tasks; renamed; merged; an older Bots says it cannot merge', (tester) async {
      final api = await board(tester);
      await tester.tap(find.text('Ship the site'));
      await settle(tester);
      // Something was delivered: the words that asked for it are folded away until their heading is tapped.
      expect(find.text('Also add a sitemap'), findsNothing);
      await tester.tap(find.text('What you said'));
      await settle(tester);
      expect(find.text('Also add a sitemap'), findsOneWidget);
      expect(find.text('What was delivered'), findsOneWidget);
      expect(find.text('Staging is up.'), findsOneWidget);
      await tester.scrollUntilVisible(find.text('Deploy the site'), 200);
      expect(find.text('The tasks behind it (1)'), findsOneWidget);

      await tester.tap(find.byTooltip('More').last);
      await settle(tester);
      await tester.tap(find.text('Rename'));
      await settle(tester);
      await tester.enterText(find.byType(TextField), 'Ship the new site');
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last, isA<(String, Map<String, Object?>)>().having((p) => p.$1, 'path', 'needs/nwork0001/rename').having((p) => p.$2, 'body', {'title': 'Ship the new site'}));

      // Merge, on a Bots without the route.
      api.answers['needs/nwork0001/merge'] = (_) => {'ok': false, 'reason': 'no such route'};
      await tester.tap(find.byTooltip('More').last);
      await settle(tester);
      await tester.tap(find.text('Merge into another card'));
      await settle(tester);
      await tester.tap(find.text('Pick a domain'));
      await settle(tester);
      await tester.tap(find.text('Merge into another card').last);
      await settle(tester);
      expect(api.posts.last.$2, {'into': 'nwait0001'});
      expect(find.textContaining('newer Bots'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    test('newestFirst: newest on top, the later of two at once first, places kept', () {
      expect(newestFirst([5, 7, 7, 6], (x) => x), [(n: 2, item: 7), (n: 1, item: 7), (n: 3, item: 6), (n: 0, item: 5)]);
      expect(newestFirst(<int>[], (x) => x), isEmpty);
    });

    testWidgets('what was delivered and what a task reported: newest on top and open, older ones folded, each keeping its state', (tester) async {
      // Many short lines: long enough to fold, and together no taller than a paragraph.
      String long(String name) => [name, for (var i = 0; i < 16; i++) 'l$i'].join('\n');
      Map<String, Object?> entry(int at, String text) => {'at': t0 + at, 'status': 'progress', 'botId': 'b2', 'ticket': 'tk1', 'text': long(text)};
      List<(String, bool)> shown(Type page) => [
            for (final e in find.descendant(of: find.byType(page), matching: find.byType(Folded, skipOffstage: false), skipOffstage: false).evaluate())
              if ((e.widget as Folded).text.startsWith('No. '))
                ((e.widget as Folded).text.split('\n').first, find.descendant(of: find.byWidget(e.widget, skipOffstage: false), matching: find.text('Show less', skipOffstage: false), skipOffstage: false).evaluate().isNotEmpty),
          ];
      final entries = [entry(1000, 'No. 1'), entry(2000, 'No. 2')];
      final api = await board(tester);
      tester.view.physicalSize = const Size(1179, 6000); // all of it on screen, so every entry is built
      api.gets['needs/nwork0001'] = () => {...sampleCard(), 'results': [...entries]};
      api.gets['tickets/tk1'] = () => {'id': 'tk1', 'title': 'Deploy the site', 'botId': 'b2', 'stage': 'working', 'reports': [...entries]};
      await tester.tap(find.text('Ship the site'));
      await settle(tester);
      expect(shown(CardPage), [('No. 2', true), ('No. 1', false)]);

      // A third comes in on top: it is open, and the others stay as they were.
      entries.add(entry(3000, 'No. 3'));
      final app = ProviderScope.containerOf(tester.element(find.byType(CardPage)));
      unawaited(app.read(needProvider('nwork0001').notifier).reload());
      await settle(tester);
      expect(shown(CardPage), [('No. 3', true), ('No. 2', true), ('No. 1', false)]);

      // The task's own page, the same way.
      unawaited(tester.state<NavigatorState>(find.byType(Navigator).first).push(MaterialPageRoute<void>(builder: (_) => const TaskPage(ticketId: 'tk1'))));
      await settle(tester);
      expect(shown(TaskPage), [('No. 3', true), ('No. 2', false), ('No. 1', false)]);
      entries.add(entry(3000, 'No. 4'));
      unawaited(app.read(ticketProvider('tk1').notifier).reload());
      await settle(tester);
      expect(shown(TaskPage), [('No. 4', true), ('No. 3', true), ('No. 2', false), ('No. 1', false)]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a new card goes to To do; a project is made', (tester) async {
      final api = await board(tester);
      await tester.tap(find.text('New card'));
      await settle(tester);
      await tester.enterText(find.widgetWithText(TextField, 'Title'), 'Plan the launch');
      await tester.pump();
      await tester.tap(find.text('Add to To do'));
      await settle(tester);
      final create = api.posts.where((p) => p.$1 == 'needs/create').single.$2;
      expect(create['title'], 'Plan the launch');
      expect(create['start'], isFalse);
      expect(find.text('Added to To do.'), findsOneWidget);

      await tester.tap(find.byTooltip('More').first);
      await settle(tester);
      await tester.tap(find.text('Projects'));
      await settle(tester);
      expect(find.text('One-person company'), findsOneWidget);
      await tester.tap(find.text('New project'));
      await settle(tester);
      await tester.enterText(find.widgetWithText(TextField, 'Name'), 'Website');
      await tester.pump();
      await tester.tap(find.text('Save'));
      await settle(tester);
      expect(api.posts.last.$1, 'projects/save');
      expect((api.posts.last.$2['project'] as Map)['name'], 'Website');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a task names its card, which opens', (tester) async {
      await board(tester);
      await tester.tap(find.text('Ship the site'));
      await settle(tester);
      await tester.scrollUntilVisible(find.text('Deploy the site'), 200);
      await tester.tap(find.text('Deploy the site'));
      await settle(tester);
      expect(find.textContaining('Its card · OPC-2'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a message about a task opens its request too, from its header and its menu; between bots also on a narrow phone', (tester) async {
      final api = await openApp(tester);
      tester.view.physicalSize = const Size(1080, 2400); // 360 wide
      const request = {'id': 'nwork0001', 'title': 'Ship the site', 'ref': 'OPC-2'};
      Map<String, Object?> m(String id, String from, String to, String kind, String ticket, int at, {String status = '', Object? request}) => {
            'id': id,
            'from': from,
            'to': to,
            'chat': 'b1',
            'kind': kind,
            'text': 'Words of $id',
            'at': t0 + at * hour,
            'ticket': ticket,
            if (status.isNotEmpty) 'status': status,
            'request': ?request,
          };
      api.gets['messages'] = () => {
            'items': [
              m('follow', 'user', 'b2', 'user', 'tk1', 1, request: request),
              m('between', 'b2', 'b1', 'dm', 'tk1', 2, status: 'blocked', request: request),
              m('report', 'b2', 'user', 'reply', 'tk1', 3, status: 'done', request: request),
              // A schedule's task is for no request; an older Host says of none.
              m('none', 'b3', 'user', 'reply', 'tk3', 4, status: 'done'),
            ],
            'threads': {},
          };
      api.gets['needs/nwork0001'] = sampleCard;
      api.gets['projects'] = sampleProjects;
      api.state = {...sampleState(), 'display': {'botMessages': 'full'}};
      await ProviderScope.containerOf(tester.element(find.byType(Scaffold).first)).read(botsProvider.notifier).refreshState();
      await tester.tap(find.text('Atlas').first);
      await settle(tester);
      expect(tester.takeException(), isNull, reason: 'the header of a message between bots fits');
      Finder inRow(Type row, String text, String label) => find.descendant(of: find.ancestor(of: find.text(text), matching: find.byType(row)), matching: find.text(label));
      for (final (row, id, n) in [(UserMessage, 'follow', 1), (TrafficItem, 'between', 1), (BotMessage, 'report', 1), (BotMessage, 'none', 0)]) {
        expect(inRow(row, 'Words of $id', 'Open task'), findsOneWidget, reason: id);
        expect(inRow(row, 'Words of $id', 'Open request'), findsNWidgets(n), reason: id);
      }

      await tester.tap(inRow(BotMessage, 'Words of report', 'Open request'));
      await settle(tester);
      expect(find.byType(CardPage), findsOneWidget);
      expect(find.text('Ship the site'), findsWidgets);
      await tester.tap(find.byType(BackButton).last);
      await settle(tester);

      await tester.longPress(find.text('Words of follow'));
      await settle(tester);
      expect(find.text('OPC-2 Ship the site'), findsOneWidget);
      // On its side the menu is short, and scrolls to its last entry.
      tester.view.physicalSize = const Size(2400, 1080);
      await settle(tester);
      expect(tester.takeException(), isNull);
      await tester.ensureVisible(find.widgetWithText(ListTile, 'Open request'));
      await settle(tester);
      await tester.tap(find.widgetWithText(ListTile, 'Open request'));
      await settle(tester);
      expect(find.byType(CardPage), findsOneWidget);
    });

    testWidgets('Board badge shows review count separately from Waiting and app icon badge', (tester) async {
      final push = FakePush();
      final api = await openApp(tester, push: push);
      api.state = {
        ...sampleState(),
        'needs': {'waiting': 1, 'working': 0, 'review': 2},
      };
      final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));
      await container.read(botsProvider.notifier).refreshState();
      await settle(tester);

      // Waiting badge is 3 (2 asks + 1 failed task); Board badge is 2; app icon badge stays 3.
      final navBar = find.byType(NavigationBar);
      expect(find.descendant(of: navBar, matching: find.text('3')), findsOneWidget);
      expect(find.descendant(of: navBar, matching: find.text('2')), findsOneWidget);
      expect(push.badge, 3, reason: 'app icon badge tracks Waiting only, never To review');

      // Board tab shows fixed 5 tabs and empty state for To review when none await.
      api.gets['needs'] = sampleNeeds;
      api.gets['projects'] = sampleProjects;
      await tester.tap(find.text('Board'));
      await settle(tester);
      final reviewTab = find.descendant(of: find.byType(TabBar), matching: find.text('To review'));
      await tester.ensureVisible(reviewTab);
      await tester.tap(reviewTab);
      await settle(tester);
      expect(find.text('No results to review.'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('opening a card in To review sends viewed once using canonical id, refreshes board and state, and retries after failure', (tester) async {
      final api = await openApp(tester);
      var review = true;
      var completion = 1;
      var failStep = 0;

      Map<String, Object?> reviewCard() => {
            ...card('nrev0001', 'done', title: 'Ship the report', ref: 'OPC-9', projectId: 'pj1', at: t0 + 5 * hour, extra: {
              'endedAt': t0 + 5 * hour,
              'finishedAt': t0 + 5 * hour,
              if (review) ...{'review': true, 'completion': completion},
            }),
            'asks': const <Object?>[],
            'results': [
              {'at': t0 + 5 * hour, 'botId': 'b2', 'ticket': 'tk9', 'text': 'Report is ready.'},
            ],
            'tickets': const <Object?>[],
          };

      void syncState() {
        api.state = {
          ...sampleState(),
          'needs': {'waiting': 1, 'working': 0, 'review': review ? 1 : 0},
        };
      }

      syncState();
      api.gets['needs'] = () => {'items': [reviewCard()], 'next_offset': null};
      api.gets['projects'] = sampleProjects;
      api.gets['needs/nrev0001'] = reviewCard;
      api.gets['needs/OPC-9'] = reviewCard;
      api.answers['needs/nrev0001/viewed'] = (body) {
        failStep++;
        if (failStep == 1) throw const ApiException(ApiFailure.unreachable, 'temporary failure');
        if (failStep == 2) return {'ok': false, 'reason': 'busy'};
        if (body['completion'] == completion) {
          review = false;
          syncState();
        }
        return {'ok': true, 'review': review};
      };

      final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));
      await container.read(botsProvider.notifier).refreshState();
      await settle(tester);

      // Open CardPage by reference (OPC-9): path must still use canonical id nrev0001.
      final nav = Navigator.of(tester.element(find.byType(Scaffold).first));
      unawaited(nav.push(MaterialPageRoute<void>(builder: (_) => const CardPage(needRef: 'OPC-9'))));
      await settle(tester);

      // First attempt threw -> allowed to retry on reload.
      expect(api.posts.where((p) => p.$1 == 'needs/OPC-9/viewed'), isEmpty, reason: 'must use canonical id, never ref');
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0001/viewed').length, 1);
      expect(review, isTrue, reason: 'first attempt threw');

      // Second attempt returned ok:false -> still allowed to retry on reload.
      await container.read(needProvider('OPC-9').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0001/viewed').length, 2);
      expect(review, isTrue, reason: 'second attempt returned ok:false');

      // Third attempt succeeds once.
      await container.read(needProvider('OPC-9').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0001/viewed').length, 3);
      expect(api.posts.last.$2, {'completion': 1});
      expect(review, isFalse);
      expect(container.read(botsProvider).state?.needsReview, 0, reason: 'state refreshed');

      // Rebuilding or reloading again does not re-send the same completion.
      await container.read(needProvider('OPC-9').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0001/viewed').length, 3);

      // Second completion round triggers a new reminder and a new viewed receipt.
      review = true;
      completion = 2;
      syncState();
      await container.read(needProvider('OPC-9').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0001/viewed').length, 4);
      expect(api.posts.last.$2, {'completion': 2});
      expect(review, isFalse);

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('does not send viewed while app is in background or card page is covered; sends once visible', (tester) async {
      final api = await openApp(tester);
      var review = true;
      var completion = 1;

      Map<String, Object?> reviewCard() => {
            ...card('nrev0002', 'done', title: 'Audit logs', ref: 'OPC-10', projectId: 'pj1', at: t0 + 5 * hour, extra: {
              'endedAt': t0 + 5 * hour,
              'finishedAt': t0 + 5 * hour,
              if (review) ...{'review': true, 'completion': completion},
            }),
            'asks': const <Object?>[],
            'results': [
              {'at': t0 + 5 * hour, 'botId': 'b2', 'ticket': 'tk10', 'text': 'Audit complete.'},
            ],
            'tickets': [
              {'id': 'tk10', 'title': 'Run audit', 'botId': 'b2', 'stage': 'done', 'requester': {'kind': 'user'}, 'createdAt': t0, 'updatedAt': t0 + 5 * hour},
            ],
          };

      api.gets['needs'] = () => {'items': [reviewCard()], 'next_offset': null};
      api.gets['projects'] = sampleProjects;
      api.gets['needs/nrev0002'] = reviewCard;
      api.gets['tickets/tk10'] = () => {'id': 'tk10', 'title': 'Run audit', 'botId': 'b2', 'stage': 'done'};
      api.answers['needs/nrev0002/viewed'] = (body) {
        if (body['completion'] == completion) review = false;
        return {'ok': true, 'review': review};
      };

      final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));

      // 1. Background: opening card while hidden does not send viewed.
      container.read(foregroundProvider.notifier).set(false);
      await tester.pump();
      final nav = Navigator.of(tester.element(find.byType(Scaffold).first));
      unawaited(nav.push(MaterialPageRoute<void>(builder: (_) => const CardPage(needRef: 'nrev0002'))));
      await settle(tester);
      expect(find.text('Audit logs'), findsOneWidget);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed'), isEmpty, reason: 'app is in background');

      // Returning to foreground sends viewed once.
      container.read(foregroundProvider.notifier).set(true);
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed').length, 1);
      expect(review, isFalse);

      // 2. Covered by another page: push TaskPage over CardPage, then complete round 2 underneath.
      await tester.scrollUntilVisible(find.text('Run audit'), 200);
      await tester.tap(find.text('Run audit'));
      await settle(tester);
      review = true;
      completion = 2;
      await container.read(needProvider('nrev0002').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed').length, 1, reason: 'card page is covered by task page');

      // Popping TaskPage brings CardPage back on top -> sends viewed for completion 2.
      nav.pop();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed').length, 2);
      expect(api.posts.last.$2, {'completion': 2});
      expect(review, isFalse);

      // 3. Real AppLifecycleState transition through LifecycleGate: inactive -> hidden prevents viewed until inactive -> resumed.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      await tester.pump();
      review = true;
      completion = 3;
      await container.read(needProvider('nrev0002').notifier).reload();
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed').length, 2, reason: 'LifecycleGate marks hidden as background');

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0002/viewed').length, 3);
      expect(api.posts.last.$2, {'completion': 3});
      expect(review, isFalse);

      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('opening a To review card from BoardTab moves it to Done and clears the Board badge; already-done card sends no viewed', (tester) async {
      final api = await openApp(tester);
      var review = true;

      Map<String, Object?> reviewCard() => {
            ...card('nrev0003', 'done', title: 'Monthly summary', ref: 'OPC-11', projectId: 'pj1', at: t0 + 6 * hour, extra: {
              'endedAt': t0 + 6 * hour,
              'finishedAt': t0 + 6 * hour,
              if (review) ...{'review': true, 'completion': 1},
            }),
            'asks': const <Object?>[],
            'results': [
              {'at': t0 + 6 * hour, 'botId': 'b2', 'ticket': 'tk11', 'text': 'Summary done.'},
            ],
            'tickets': const <Object?>[],
          };
      Map<String, Object?> oldDoneCard() => {
            ...card('ndone0002', 'done', title: 'Previous release', ref: 'OPC-1', projectId: 'pj1', at: t0 + hour, extra: {'endedAt': t0 + hour}),
            'asks': const <Object?>[],
            'results': const <Object?>[],
            'tickets': const <Object?>[],
          };

      void syncState() {
        api.state = {
          ...sampleState(),
          'needs': {'waiting': 1, 'working': 0, 'review': review ? 1 : 0},
        };
      }

      syncState();
      api.gets['needs'] = () => {'items': [reviewCard(), oldDoneCard()], 'next_offset': null};
      api.gets['projects'] = sampleProjects;
      api.gets['needs/nrev0003'] = reviewCard;
      api.gets['needs/ndone0002'] = oldDoneCard;
      api.answers['needs/nrev0003/viewed'] = (body) {
        if (body['completion'] == 1) {
          review = false;
          syncState();
        }
        return {'ok': true, 'review': review};
      };

      final container = ProviderScope.containerOf(tester.element(find.byType(Scaffold).first));
      await container.read(botsProvider.notifier).refreshState();
      await settle(tester);

      // Board icon badge shows 1.
      final navBar = find.byType(NavigationBar);
      expect(find.descendant(of: navBar, matching: find.text('1')), findsOneWidget);

      await tester.tap(find.text('Board'));
      await settle(tester);
      final reviewTab = find.descendant(of: find.byType(TabBar), matching: find.text('To review'));
      await tester.ensureVisible(reviewTab);
      await tester.tap(reviewTab);
      await settle(tester);
      expect(find.text('Monthly summary'), findsOneWidget);
      expect(find.text('Previous release'), findsNothing);

      // Open the To review card -> marks viewed, refreshes board & state.
      await tester.tap(find.text('Monthly summary'));
      await settle(tester);
      expect(api.posts.where((p) => p.$1 == 'needs/nrev0003/viewed').length, 1);

      // Navigate back -> card left To review, Board badge cleared, card now in Done.
      await tester.tap(find.byType(BackButton).last);
      await settle(tester);
      expect(find.text('Monthly summary'), findsNothing);
      expect(find.text('No results to review.'), findsOneWidget);
      expect(find.descendant(of: navBar, matching: find.text('1')), findsNothing);

      final doneTab = find.descendant(of: find.byType(TabBar), matching: find.text('Done'));
      await tester.ensureVisible(doneTab);
      await tester.tap(doneTab);
      await settle(tester);
      expect(find.text('Monthly summary'), findsOneWidget);
      expect(find.text('Previous release'), findsOneWidget);

      // Opening an already-done card (without review flag) does not send viewed.
      await tester.tap(find.text('Previous release'));
      await settle(tester);
      expect(api.posts.where((p) => p.$1.endsWith('/viewed')).length, 1);

      await tester.pumpWidget(const SizedBox());
    });
  });
}
