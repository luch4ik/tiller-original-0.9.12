package online.luchik.helm

import kotlin.test.*

class ContextCapturePolicyTest {
    @Test fun locationRequiresEveryApplicableGate() {
        for(foreground in listOf(false,true))
            for(coarse in listOf(false,true))
                for(background in listOf(false,true))
                    for(location in listOf(false,true))
                        for(permission in listOf(false,true)) {
                            val actual=contextLocationAllowed(foreground,coarse,background,location,permission)
                            val expected=coarse && (foreground || (background && location && permission))
                            assertEquals(expected,actual,"foreground=$foreground coarse=$coarse background=$background location=$location permission=$permission")
                        }
    }
}
