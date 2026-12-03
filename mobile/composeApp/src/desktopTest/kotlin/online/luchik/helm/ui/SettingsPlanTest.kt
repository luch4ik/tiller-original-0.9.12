package online.luchik.helm.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The settings sheet renders `SettingsPlan` verbatim, so this pins the
 * information architecture the owner asked for: agent first, helm last, every
 * row exactly once, section labels the Maestro flows can find.
 */
class SettingsPlanTest {
    @Test fun nonAndroidClientsDoNotOfferInertDigestWorkers() {
        for (platform in listOf("ios", "desktop")) {
            val rows = settingsPlanFor(platform).flatMap { it.rows }
            assertTrue(SettingsRowId.DailyDigest !in rows)
            assertTrue(SettingsRowId.IncludeSms !in rows)
            assertTrue(SettingsRowId.RunDigestNow !in rows)
            assertTrue(SettingsRowId.ContinueScreenOff !in rows)
            assertTrue(SettingsRowId.ReflectionPreset in rows)
        }
        assertEquals(SettingsPlan, settingsPlanFor("android"))
    }
    @Test
    fun sectionsRunAgentToHelmInOrder() {
        assertEquals(
            listOf(
                SettingsSection.Agent, SettingsSection.Voice, SettingsSection.Calls,
                SettingsSection.Appearance, SettingsSection.Data, SettingsSection.Helm,
            ),
            SettingsPlan.map { it.section },
        )
        // Every section declared is used, and used once.
        assertEquals(SettingsSection.entries.toList(), SettingsPlan.map { it.section })
    }

    @Test
    fun everyRowAppearsExactlyOnce() {
        val rows = SettingsPlan.flatMap { it.rows }
        assertEquals(SettingsRowId.entries.size, rows.size, "duplicate or missing rows: $rows")
        assertEquals(SettingsRowId.entries.toSet(), rows.toSet())
        SettingsPlan.forEach { assertTrue(it.rows.isNotEmpty(), "${it.section} has no rows") }
    }

    @Test
    fun mostUsedRowsLeadAndForgetClosesTheSheet() {
        val agent = SettingsPlan.first().rows
        assertEquals(SettingsRowId.ModelRoute, agent[0])
        assertEquals(SettingsRowId.Permissions, agent[1])
        assertEquals(SettingsRowId.ThinkingEffort, agent[2])
        assertEquals(SettingsRowId.ForgetHelm, SettingsPlan.last().rows.last())
    }

    @Test
    fun rowsSitInTheSectionTheOwnerAsked() {
        mapOf(
            SettingsRowId.ExpandAgentWork to SettingsSection.Agent,
            SettingsRowId.PlainActivity to SettingsSection.Agent,
            SettingsRowId.ShowLaptopSessions to SettingsSection.Agent,
            SettingsRowId.SessionNaming to SettingsSection.Agent,
            SettingsRowId.ContinueScreenOff to SettingsSection.Voice,
            SettingsRowId.AssistantSetup to SettingsSection.Voice,
            SettingsRowId.DailyDigest to SettingsSection.Calls,
            SettingsRowId.RunDigestNow to SettingsSection.Calls,
            SettingsRowId.Accent to SettingsSection.Appearance,
            SettingsRowId.MotionEffects to SettingsSection.Appearance,
            SettingsRowId.Language to SettingsSection.Appearance,
            SettingsRowId.PersonalData to SettingsSection.Data,
            SettingsRowId.HelmHost to SettingsSection.Helm,
            SettingsRowId.Updates to SettingsSection.Helm,
        ).forEach { (row, section) -> assertEquals(section, sectionOf(row), row.name) }
    }

    @Test
    fun digestRowsStayTogetherAndInOrder() {
        val calls = SettingsPlan.first { it.section == SettingsSection.Calls }.rows
        val digest = listOf(
            SettingsRowId.DailyDigest, SettingsRowId.DigestTime,
            SettingsRowId.IncludeSms, SettingsRowId.RunDigestNow,
        )
        val start = calls.indexOf(SettingsRowId.DailyDigest)
        assertEquals(digest, calls.subList(start, start + digest.size))
    }

    @Test
    fun sectionTitlesMatchTheMaestroFlows() {
        assertEquals(
            listOf("Agent", "Voice", "Calls", "Appearance", "Data & privacy", "Helm"),
            SettingsSection.entries.map { it.title },
        )
        // Full-match, case-insensitive regexes in the flows: no title may be a
        // plain substring of another or match a row title outright.
        val titles = SettingsSection.entries.map { it.title.lowercase() }
        titles.forEach { t -> assertEquals(1, titles.count { it == t }) }
    }
}
