rootProject.name = "drycommit-jvm"

val modules = listOf(
    "drycommit-core-kt",
    "drycommit-driver-preflight",
    "drycommit-driver-jdbc",
    "drycommit-driver-k8s",
    "drycommit-spring-ai-starter",
)

modules.forEach { moduleName ->
    include(":$moduleName")
    project(":$moduleName").projectDir = file("jvm/$moduleName")
}
